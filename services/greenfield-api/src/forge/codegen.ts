/**
 * Forge deterministic codegen (Founder Alpha) — universal generator, v8.
 *
 * A Forge draft is JSON data, never code. Codegen is a pure function of the
 * draft + the pinned template: it emits the registry adapter manifest
 * (Greenfield Module Manifest v2 for modules and plugins; the panel
 * manifest, the MV3 manifest, or the MPS product manifest for the other
 * kinds), the MPS 1.0 product manifest, the package.json scaffold, the
 * type-specific payload files, and the canonical package bytes whose
 * SHA-256 is the artifact digest the publisher signs. No model call, no
 * network, no randomness, no timestamps in the output: the same draft +
 * the same template pin always produce byte-identical output.
 *
 * One draft, one contribution, one package, one hash. A family is N
 * drafts, not one mega-draft; the family is an additional verification
 * layer (the family-links check), never a shortcut around per-item
 * review.
 *
 * Version facts (confirmed in code, not docs):
 * - The live registry validator accepts Standard 2.0.0 / 2.1.0 only
 *   (MODULA_MODULE_STANDARD_VERSION = '2.1.0'). The template in
 *   templates/modula-module/ ships Standard 2.1.0 (Builder Programme
 *   step 1): its manifest is the same shape codegen emits for a fresh
 *   draft, with example (external) publisher, licence, and source values
 *   in place of the first-party ones. Codegen generates the v2 adapter
 *   manifest directly (standardVersion '2.1.0') and uses the template for
 *   the scaffold shape (package.json + src/ layout) and the source-commit
 *   pin. A draft pinned to an older pin is stale and must regenerate
 *   before it can validate or publish (FORGE_TEMPLATE_STALE).
 * - `productUiVersion` is not a field anywhere in this repo or in
 *   modula-product-standard. The MPS product contract carries its version
 *   as productStandard ('1.0-RC') + schema ('modula.product.1.0') and the
 *   frontend artifact carries schemaVersion ('1.0.0'). Validation checks
 *   exactly those fields, and names them in failures.
 * - The 10 MiB generator limit is not enforced anywhere in server code
 *   (only the 50 MiB Distribution 03 limit is, in the GitHub sync path).
 *   Forge enforces both and reports both; the 10 MiB limit binds.
 * - v6 keeps a v5 module draft byte-identical: a draft carrying no new
 *   fields generates the exact v5 bytes (proven by the byte-equality
 *   test, B2). The pin bump stales v5 drafts once by design; regenerating
 *   them is a byte-wise no-op.
 */
import {gzipSync} from 'node:zlib'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {generateForgePanel, validateGeneratedPanel} from './codegen-panel.js'
import {parseModuleSurfaces, surfaceContributions, surfaceSurvivalFailures, type ForgeDraftBoardSurface, type ForgeDraftComposerPanel, type ForgeDraftProfileTab, type ForgeDraftWidget} from './codegen-surfaces.js'
import {generateForgeGame, validateGeneratedGame} from './codegen-game.js'
import {generateForgePlugin, validateGeneratedPlugin} from './codegen-plugin.js'
import {generateForgeExtension, mv3MatchPattern, validateGeneratedExtension} from './codegen-extension.js'
import {
  generateForgeTool,
  validateGeneratedTool,
  hostSurfaceFromMember,
  TOOL_CONTRIBUTION_KINDS,
  TOOL_AI_OPERATION_KINDS,
  TOOL_FORMATTER_OPERATION_KINDS,
  TOOL_TRANSLATE_LANGUAGES,
  TOOL_REWRITE_TONES,
  TOOL_HOST_CAPABILITY_ID_PATTERN,
  TOOL_V1_HOST_CAPABILITIES,
  type ForgeHostSurface,
} from './codegen-tool.js'
import {validateMpsFrontendArtifact} from '@modula/greenfield-product-standard'
import {
  GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
  OPENING_SECTION_VERSION,
  classifyPermissionRisk,
  collectOnboardingAssets,
  collectOpeningAssets,
  createDefaultModuleSectionVersions,
  EFFECT_MAX_EFFECTS_PER_MODULE,
  hasOpeningMedia,
  isSupportedModulePermission,
  manifestChecksum,
  monetisationDeclarationsAgree,
  monetisationMismatchReason,
  monetisationModeOf,
  openingItemsFromGrouped,
  satisfiesSemverRange,
  validateBrowserExtensionDeclaration,
  validateGreenfieldModuleManifest,
  validateGreenfieldModuleMonetisation,
  validateOpening,
  validateOpeningAssetsAgainstPackage,
  validatePermissionRequest,
  type EffectCategory,
  type EffectSpec,
  type EffectSurface,
  type GreenfieldBrowserExtensionPageAction,
  type GreenfieldBrowserExtensionReaderTweaks,
  type GreenfieldModuleManifest,
  type GreenfieldModuleMonetisation,
  type GreenfieldModuleOpening,
  type GreenfieldModulePlatform,
} from '@modula/greenfield-module-manifest'
import {validateEffectDefinition} from '../domains/effects/spec.js'
import {
  FORGE_CONVERTER_UNITS,
  FORGE_DISTRIBUTION_LIMIT_BYTES,
  FORGE_EXPANDED_LIMIT_BYTES,
  FORGE_EXTENSION_MV3_PERMISSIONS,
  FORGE_FRONTEND_CONTRACT_LIMIT_BYTES,
  FORGE_FRONTEND_SCHEMA_VERSION,
  FORGE_GAME_ARTIFACT_LIMIT_BYTES,
  FORGE_PACKAGE_LIMIT_BYTES,
  FORGE_PLUGIN_HOOKS,
  FORGE_PRODUCT_SCHEMA,
  FORGE_PRODUCT_STANDARD,
  FORGE_PUBLISHER_DISPLAY_NAME,
  FORGE_PUBLISHER_ID,
  FORGE_PUBLISHER_WEBSITE,
  FORGE_PUZZLE_PIECES,
  FORGE_RECORD_SCHEMA_LIMIT_BYTES,
  FORGE_RUNNER_OBSTACLES,
  FORGE_RUNNER_POWERUPS,
  FORGE_SOURCE_REPOSITORY,
  FORGE_MANIFEST_PATH,
  FORGE_STANDARD_VERSION,
  FORGE_TEMPLATE_PIN,
  mpsFamilyId,
  FORGE_TEMPLATE_SOURCE_COMMIT,
  FORGE_TEMPLATES_BY_TYPE,
  FORGE_VOXEL_BLOCKS,
  bindManifestIntegrity,
  canonicalPackageBytes,
  deepLinkFor,
  isCanonicalForgeLinkRoute,
  fail,
  gzippedSize,
  sha256Hex,
  type ForgeContributionType,
} from './codegen-shared.js'

export {
  FORGE_TEMPLATE_PIN,
  FORGE_TEMPLATE_SOURCE_COMMIT,
  FORGE_STANDARD_VERSION,
  FORGE_PUBLISHER_ID,
  FORGE_PUBLISHER_DISPLAY_NAME,
  FORGE_PUBLISHER_WEBSITE,
  FORGE_SOURCE_REPOSITORY,
  FORGE_MANIFEST_PATH,
  FORGE_PRODUCT_STANDARD,
  FORGE_PRODUCT_SCHEMA,
  FORGE_FRONTEND_SCHEMA_VERSION,
  FORGE_PACKAGE_LIMIT_BYTES,
  FORGE_DISTRIBUTION_LIMIT_BYTES,
  FORGE_EXPANDED_LIMIT_BYTES,
  FORGE_FRONTEND_CONTRACT_LIMIT_BYTES,
  FORGE_RECORD_SCHEMA_LIMIT_BYTES,
  FORGE_GAME_ARTIFACT_LIMIT_BYTES,
  FORGE_CONTRIBUTION_TYPES,
  FORGE_MODULE_TEMPLATES,
  FORGE_PANEL_TEMPLATES,
  FORGE_GAME_TEMPLATES,
  FORGE_PLUGIN_TEMPLATES,
  FORGE_EXTENSION_TEMPLATES,
  FORGE_TOOL_TEMPLATES,
  FORGE_TEMPLATES_BY_TYPE,
} from './codegen-shared.js'
export {ForgeCodegenError, listTarGzEntries, sha256Hex} from './codegen-shared.js'
export type {ForgeContributionType} from './codegen-shared.js'
export type {ForgeDraftBoardSurface, ForgeDraftComposerPanel, ForgeDraftComposerPanelItem, ForgeDraftProfileTab, ForgeDraftWidget} from './codegen-surfaces.js'

export type ForgeDraftPermission = {permission: string; reason: string}
export type ForgeDraftField = {
  name: string
  type: 'string' | 'number' | 'boolean' | 'date' | 'enum'
  required?: boolean
  enumValues?: string[]
  maxLength?: number
}
/** A Standard 2.0 extension point a Forge module declares so tools can attach to it (design §1.6). */
export type ForgeDraftExtensionPoint = {
  id: string
  title?: string
  contributionKinds: string[]
  requiredCapability?: string
  maxContributions?: number
}

/** A tool's host declaration: exactly one host in v1 (design §1.6). */
export type ForgeDraftToolHost = {moduleId: string; versionRange: string}

/** A host capability the tool consumes, in distribution grammar (design §0). */
export type ForgeDraftHostCapability = {id: string; version: string; required: boolean; fallback?: string}

/** One contribution a tool makes to its host (design §1.6). The id is
 * the full namespaced id (`<toolId>.contrib.<local>`); actionId /
 * functionId / viewId are LOCAL — codegen derives the namespaced forms. */
export type ForgeDraftToolContribution = {
  id: string
  title: string
  kind: string
  extensionPoint: string
  actionId?: string
  functionId?: string
  viewId?: string
  requiredCapability?: string
  priority?: number
}

/** One operation a tool performs (ai-assistant / formatter, design §1.6). */
export type ForgeDraftToolOperation = {
  id: string
  kind: string
  contributionId: string
  input: 'note' | 'selection' | 'record'
  output: 'preview' | 'insert' | 'apply'
  targetLanguage?: string
  tone?: string
}

/** One automation rule (design §1.6). The event and the action
 * function are validated against the host surface at validate time. */
export type ForgeDraftToolRule = {
  id: string
  event: string
  match: {field: string; pattern: string; kind: 'keyword' | 'equals'}
  action: {functionId: string; args?: Record<string, string>}
}

export type ForgeDraftCollection = {id: string; title: string; fields?: ForgeDraftField[]}
export type ForgeDraftFunction = {
  id: string
  title: string
  executionMode: 'host' | 'server'
  mutating: boolean
  capabilities?: string[]
}

/**
 * A Newsroom editor declared by a Forge draft. Mirrors
 * GreenfieldModuleNewsroomContribution exactly: the same base fields
 * (id/title/description/platforms/enabledByDefault) plus editorId, kind,
 * audience and blocks. `id` is optional here because codegen derives it
 * from moduleId + editorId; a draft-supplied id must agree with the
 * derived id or parsing fails closed.
 */
export type ForgeDraftNewsroomEditor = {
  id?: string
  title: string
  description?: string
  platforms?: GreenfieldModulePlatform[]
  enabledByDefault?: boolean
  editorId: string
  kind: 'announcement' | 'release-note' | 'paper'
  audience: 'module-installers' | 'everyone' | 'test-group'
  blocks: Array<'wordmark' | 'headline' | 'standfirst' | 'story' | 'summary' | 'button'>
}

export type ForgeDraftPageAction = GreenfieldBrowserExtensionPageAction
export type ForgeDraftReaderTweaks = GreenfieldBrowserExtensionReaderTweaks

/**
 * A browser extension declared by a Forge draft. Mirrors
 * GreenfieldModuleBrowserExtensionContribution: the same base fields
 * (id/title/description/platforms/enabledByDefault) plus extensionId and
 * the browser-declaration fields (matches, blockRules, css, pageActions,
 * reader). `id` is optional here because codegen derives it from moduleId
 * + extensionId; a draft-supplied id must agree with the derived id or
 * parsing fails closed. publisherName / summary are module-level: codegen
 * derives them for the top-level `browser` section from the Forge publisher
 * and the entry's description/title.
 *
 * Forge v1 supports a single browser extension per module: the top-level
 * `browser` manifest section is singular, so a draft declaring more than
 * one fails closed at parse time. A module needing several extensions
 * declares them as separate modules.
 */
export type ForgeDraftBrowserExtension = {
  id?: string
  title: string
  description?: string
  platforms?: GreenfieldModulePlatform[]
  enabledByDefault?: boolean
  extensionId: string
  matches: string[]
  blockRules?: unknown[]
  css?: string
  pageActions?: ForgeDraftPageAction[]
  reader?: ForgeDraftReaderTweaks
}

/**
 * An effect declared by a Forge draft (P9 Stage 1). The definition fields
 * only — kind is derived from the spec and the spec hash is computed at
 * review time, so a stored draft re-parses cleanly.
 */
export type ForgeDraftEffect = {
  effectId: string
  title: string
  description: string
  category: EffectCategory
  spec: EffectSpec
  previewAssetUrl?: string
  surfaces?: EffectSurface[]
}

/**
 * An opening experience declared by a Forge draft. The grouped v1 shape
 * (the same eleven blocks the manifest `opening` section carries); codegen
 * emits it as the typed `onboarding` section (Standard 2.1.0).
 */
export type ForgeDraftOpening = GreenfieldModuleOpening

/** Family identity, declared identically on every draft in the family (design §2.1). */
export type ForgeDraftFamily = {id: string; displayName: string}

/**
 * A declared data binding (design §2.2). The only access path a
 * non-module member has to family data. `collection` is
 * `<ownerModuleId>.<collectionId>`; `mode: "write"` requires `via`
 * `function` or `action`, never `records`.
 */
export type ForgeDraftBinding = {
  collection: string
  mode: 'read' | 'write'
  via: 'records' | 'function' | 'action'
  functionId?: string
  actionId?: string
  capabilities: string[]
}

/**
 * A declared mirror grant (design §2.2). The owner module declares, in
 * its own draft, exactly the bindings that point at it — codegen is a
 * pure function of draft + pin, so the mirror cannot be computed from
 * sibling drafts at generate time; the family-links check verifies the
 * declared grants agree exactly with the family's actual bindings.
 */
export type ForgeDraftGrant = {
  collection: string
  grantedTo: string
  mode: 'read' | 'write'
  via: 'records' | 'function' | 'action'
}

/** A declared cross-link (design §2.3). Codegen builds the deep-link URI; a draft never writes a raw URI. */
export type ForgeDraftLink = {
  target: string
  route: string
  label: string
  context?: Record<string, string>
}

/** A static UI block (basic modules, extension popups). Kinds are validated against the per-type palette. */
export type ForgeDraftBlock = {
  kind: string
  label?: string
  props?: Record<string, string>
}

export type ForgeDraftDashboardCard = {
  collection: string
  aggregate: 'count' | 'sum' | 'latest'
  field?: string
  title: string
}
export type ForgeDraftDashboard = {cards: ForgeDraftDashboardCard[]}
export type ForgeDraftScoringRule = {when: {field: string; equals: string | number | boolean}; weight: number}
export type ForgeDraftModuleScoring = {field: string; rules: ForgeDraftScoringRule[]; suggest?: boolean}
export type ForgeDraftGameScoring = {best?: boolean; achievements?: string[]}

/** Panel specs (design §1.2). */
export type ForgeDraftPanelItems = {fields?: ForgeDraftField[]}
export type ForgeDraftPanelGlance = {collection: string; showCount?: boolean; latest?: number; titleField?: string}
export type ForgeDraftPanelComposer = {collection: string; functionId: string; fields?: string[]}
export type ForgeDraftPanelUtility =
  | {kind: 'calculator'; spec: {operations: string[]}}
  | {kind: 'timer'; spec: {presetsMinutes: number[]; stopwatch: boolean}}
  | {kind: 'converter'; spec: {units: Array<{category: string; from: string; to: string}>}}

/** Game spec (design §1.3). Only the fields for the draft's template are allowed; all are closed grammars. */
export type ForgeDraftGameSpec = {
  grid?: {w: number; h: number}
  speedRamp?: {start: number; step: number; min: number}
  lives?: number
  collectible?: string
  hazard?: string
  pieces?: string[]
  linesToLevel?: number
  hold?: boolean
  board?: {w: number; h: number}
  winCondition?: 'capture' | 'connect' | 'checkmate' | 'points'
  speedCurve?: {start: number; max: number; ramp: number}
  obstacles?: string[]
  powerups?: string[]
  worldSeed?: number
  worldSize?: {x: number; y: number; z: number}
  blocks?: string[]
  seed?: number
}

/** Plugin target + rules + hooks (design §1.4). */
export type ForgeDraftPluginTarget = {moduleId: string; versionRange: string; collection: string}
export type ForgeDraftPluginRule = {
  id: string
  match: {field: string; pattern: string; kind: 'keyword' | 'regex' | 'equals'}
  tag: string
  stopOnMatch?: boolean
}
export type ForgeDraftPluginHook = {hook: string; functionId?: string; actionId?: string; requiredCapability?: string}

/** Extension specs (design §1.5). */
export type ForgeDraftExtensionPassword = {minLength: number; maxLength: number; charsets: Array<'lower' | 'upper' | 'digits' | 'symbols'>}
export type ForgeDraftExtensionCleaner = {params: string[]; keepParams?: string[]}
export type ForgeDraftExtensionReader = {fontSizes: number[]; themes: Array<'light' | 'dark' | 'sepia'>}
export type ForgeDraftExtensionDarkMode = {css: string}

export type ForgeDraftInput = {
  moduleId: string
  version: string
  name: string
  description: string
  /** Module/plugin permissions ({permission, reason} entries). Panels and
   * games declare none; extensions carry MV3 permissions in
   * `browserPermissions` instead. */
  permissions: ForgeDraftPermission[]
  /** Standalone-extension MV3 permissions (closed allowlist). */
  browserPermissions?: string[]
  contributionType: ForgeContributionType
  template: string
  family?: ForgeDraftFamily
  bindings?: ForgeDraftBinding[]
  grants?: ForgeDraftGrant[]
  links?: ForgeDraftLink[]
  collections?: ForgeDraftCollection[]
  functions?: ForgeDraftFunction[]
  /** Optional Newsroom editors: emitted as contributions.newsroom. */
  newsroom?: ForgeDraftNewsroomEditor[]
  /** Optional browser extensions: emitted as contributions.browserExtensions + the top-level `browser` section. */
  browserExtensions?: ForgeDraftBrowserExtension[]
  /** Optional effects (P9 Stage 1): emitted as contributions.effects. Data only — see effects.ts. */
  effects?: ForgeDraftEffect[]
  /** Optional surfaces (v8): emitted as contributions.profileTabs / widgets / boardSurfaces / composerPanels. See codegen-surfaces.ts for the contract and its honest limits. */
  profileTabs?: ForgeDraftProfileTab[]
  widgets?: ForgeDraftWidget[]
  boardSurfaces?: ForgeDraftBoardSurface[]
  composerPanels?: ForgeDraftComposerPanel[]
  /** Optional opening experience (grouped v1 shape): emitted as the typed `onboarding` section. Declared media is resolved against stored uploads at generate time (resolveForgeOpeningAssets). */
  opening?: ForgeDraftOpening
  /**
   * Optional monetisation declaration (§2.1): emitted verbatim into the
   * generated adapter manifest and the MPS 1.0 product manifest. Absent
   * means free. Validated by the shared manifest-package rules at parse
   * time; the agreement check (check 7) proves codegen carried it
   * unchanged into both artifacts.
   */
  monetisation?: GreenfieldModuleMonetisation
  /** Optional first-party module repo (modula-mod/<name>); defaults to FORGE_SOURCE_REPOSITORY. */
  sourceRepository?: string
  /** Immutable commit of that repository; the release tag must resolve to it. */
  sourceCommit?: string
  /**
   * Optional product dependencies (module-dependencies DESIGN §2/§6):
   * emitted into the generated manifest's `dependencies` and
   * `dependencyGraph`, and resolved against the published registry by
   * the `dependencies` validation check in ForgeService.validate().
   */
  dependencies?: ForgeDraftDependency[]
  /** Module templates: static blocks (basic). */
  blocks?: ForgeDraftBlock[]
  /** Module templates: dashboard cards (records honours them; dashboard requires them). */
  dashboard?: ForgeDraftDashboard
  /** Module template `intelligence`: deterministic scoring rules. Game templates: best score + achievements. */
  scoring?: ForgeDraftModuleScoring | ForgeDraftGameScoring
  /** Panel: host surface (v1: composer.media-panel only). */
  surface?: string
  systemImage?: string
  frameHeightPt?: number
  /** Panel templates. */
  items?: ForgeDraftPanelItems
  glance?: ForgeDraftPanelGlance
  composer?: ForgeDraftPanelComposer
  utility?: ForgeDraftPanelUtility
  /** Game templates. */
  game?: ForgeDraftGameSpec
  orientation?: 'portrait' | 'landscape'
  touchControls?: string
  graphics?: '2d' | '3d'
  /** Plugin templates. */
  target?: ForgeDraftPluginTarget
  rules?: ForgeDraftPluginRule[] | ForgeDraftToolRule[]
  hooks?: ForgeDraftPluginHook[]
  keyFields?: string[]
  onDuplicate?: 'block' | 'flag'
  audited?: {collections: string[]; events: Array<'create' | 'update' | 'delete'>}
  digest?: {collections: string[]; window: 'daily' | 'weekly'; includeCounts: boolean}
  archive?: {collection: string; rule: {field: string; olderThanDays?: number; equals?: string}; archiveCollection: string}
  /** Extension templates. */
  matches?: string[]
  blockRules?: unknown[]
  css?: string
  pageActions?: ForgeDraftPageAction[]
  reader?: ForgeDraftReaderTweaks
  popup?: {blocks?: ForgeDraftBlock[]}
  storageKey?: string
  password?: ForgeDraftExtensionPassword
  darkMode?: ForgeDraftExtensionDarkMode
  cleaner?: ForgeDraftExtensionCleaner
  readerSpec?: ForgeDraftExtensionReader
  /** Module templates: extension points tools may attach to (design §1.6). */
  extensionPoints?: ForgeDraftExtensionPoint[]
  /** Tool templates: the single host (required for tools). */
  host?: ForgeDraftToolHost
  hostCapabilities?: ForgeDraftHostCapability[]
  contributions?: ForgeDraftToolContribution[]
  operations?: ForgeDraftToolOperation[]
}

export type ForgeDraftDependency = {
  moduleId: string
  versionRange: string
  optional?: boolean
  reason?: string
}

/**
 * A stored Forge opening-media upload, as the asset endpoint records it:
 * the opening slot it fills, the blob digest, the actual byte count, and
 * the mime the client sent.
 */
export type ForgeStoredOpeningAsset = {
  slot: string
  sha256: string
  sizeBytes: number
  mime: string
}

/** One type-specific payload file (panel/game/plugin/extension sources, game bundle). */
export type ForgeGeneratedFile = {path: string; bytes: Buffer; sha256: string}

/**
 * A generated contribution. Modules keep the v5 shape (manifest is the
 * Standard 2.1.0 module manifest); panels/games/plugins/extensions carry
 * their own manifest kind in `manifest` and their payload files in
 * `files`. The package digest is always over the canonical triple
 * {manifest, product, package} with integrity blanked.
 */
export type ForgeGeneratedContribution = {
  manifest: Record<string, unknown>
  productManifest: Record<string, unknown>
  productManifestBytes: Buffer
  productManifestSha256: string
  frontendArtifact: Record<string, unknown> | null
  frontendBytes: Buffer | null
  frontendSha256: string | null
  packageJson: Record<string, unknown>
  files: ForgeGeneratedFile[]
  /** Canonical package bytes: {manifest, product, package} with the manifest's integrity fields blanked (see below). */
  packageBytes: Buffer
  packageSha256: string
  templatePin: string
  templateSourceCommit: string
  contributionType: ForgeContributionType
}

/** The module result keeps its v5 name and shape (plus the new fields). */
export type ForgeGeneratedModule = ForgeGeneratedContribution & {
  manifest: GreenfieldModuleManifest
  frontendArtifact: Record<string, unknown>
  frontendBytes: Buffer
  frontendSha256: string
}

const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/
const MODULE_ID = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/
const LOCAL_ID = /^[a-z][a-z0-9-]*$/
const SHA256 = /^[0-9a-f]{64}$/
const NEWSROOM_BLOCKS = new Set(['wordmark', 'headline', 'standfirst', 'story', 'summary', 'button'])
const NEWSROOM_PLATFORMS = new Set(['ios', 'android', 'web', 'desktop', 'server'])
const SOURCE_REPOSITORY = /^modula-mod\/[a-z0-9][a-z0-9-]*$/
const FAMILY_ID = /^[a-z][a-z0-9-]{0,63}$/
const CONTEXT_KEY = /^[a-z][a-zA-Z0-9]*$/
const PLACEHOLDER = /^\{[a-z][a-z0-9.]*\}$/
const CAPABILITY_GRAMMAR = /^records:[a-z0-9-]+(\.[a-z0-9-]+)+:(read|write)$/
const BINDING_COLLECTION = /^[a-z0-9-]+(\.[a-z0-9-]+)+\.[a-z][a-z0-9-]*$/
const SECRET_FIELD_NAME = /(key|token|secret|password)$/i
const SYSTEM_IMAGE = /^[a-z0-9.]+$/
const VERSION_RANGE = /^[\^~>=<0-9a-zA-Zx.* -]+$/
/** Module block kinds (basic template) and extension popup block kinds. */
export const MODULE_BLOCK_KINDS = new Set(['heading', 'text', 'button', 'image', 'list', 'card'])
const POPUP_BLOCK_KINDS = new Set(['heading', 'text', 'list', 'form', 'button'])
/** Calculator operations (closed set, design §1.2). */
const CALCULATOR_OPERATIONS = new Set(['add', 'subtract', 'multiply', 'divide', 'percent', 'sqrt', 'power', 'memory'])
/** Per-type top-level field allowlists (strict: a field that belongs to
 * another type fails closed). The shared envelope fields are allowed on
 * every type. */
const SHARED_DRAFT_FIELDS = [
  'moduleId', 'version', 'name', 'description', 'permissions',
  'contributionType', 'template', 'family', 'bindings', 'grants', 'links', 'sourceRepository',
]
const MODULE_DRAFT_FIELDS = [...SHARED_DRAFT_FIELDS, 'sourceCommit', 'collections', 'functions', 'newsroom', 'browserExtensions', 'effects', 'profileTabs', 'widgets', 'boardSurfaces', 'composerPanels', 'opening', 'monetisation', 'dependencies', 'blocks', 'dashboard', 'scoring', 'extensionPoints']
const PANEL_DRAFT_FIELDS = [...SHARED_DRAFT_FIELDS, 'surface', 'systemImage', 'frameHeightPt', 'items', 'glance', 'composer', 'utility']
const GAME_DRAFT_FIELDS = [...SHARED_DRAFT_FIELDS, 'game', 'orientation', 'touchControls', 'graphics', 'scoring']
const PLUGIN_DRAFT_FIELDS = [...SHARED_DRAFT_FIELDS, 'target', 'rules', 'hooks', 'keyFields', 'onDuplicate', 'audited', 'digest', 'archive']
const EXTENSION_DRAFT_FIELDS = [...SHARED_DRAFT_FIELDS, 'matches', 'blockRules', 'css', 'pageActions', 'reader', 'popup', 'storageKey', 'password', 'darkMode', 'cleaner', 'readerSpec', 'browserPermissions']
const TOOL_DRAFT_FIELDS = [...SHARED_DRAFT_FIELDS, 'host', 'hostCapabilities', 'contributions', 'operations', 'rules']
const DRAFT_FIELDS_BY_TYPE: Record<ForgeContributionType, string[]> = {
  module: MODULE_DRAFT_FIELDS,
  panel: PANEL_DRAFT_FIELDS,
  game: GAME_DRAFT_FIELDS,
  plugin: PLUGIN_DRAFT_FIELDS,
  extension: EXTENSION_DRAFT_FIELDS,
  tool: TOOL_DRAFT_FIELDS,
}

/**
 * Strict draft parsing. Anything the templates cannot express fails closed
 * as ungeneratable — codegen never guesses a manifest.
 *
 * The envelope (contributionType / template / family / bindings / links)
 * is shared; every other field is per-type, enforced by the allowlists
 * above — a `game` field on a `panel` draft fails, as does a `rules`
 * field on a `module` draft.
 *
 * Back-compat: a draft with no `contributionType` is an old module draft
 * (contributionType defaults to "module", template defaults to
 * "records" — the v5 shape). A draft that names a contributionType must
 * also name a template for that type.
 */
export function parseForgeDraftInput(value: unknown): ForgeDraftInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('FORGE_UNGENERATABLE', 'Draft must be a JSON object')
  }
  const draft = value as Record<string, unknown>
  const contributionTypeRaw = draft.contributionType
  let contributionType: ForgeContributionType = 'module'
  if (contributionTypeRaw !== undefined) {
    if (typeof contributionTypeRaw !== 'string' || !(FORGE_TEMPLATES_BY_TYPE as Record<string, readonly string[]>)[contributionTypeRaw]) {
      fail('FORGE_UNGENERATABLE', `Unknown contributionType: ${String(contributionTypeRaw)}`)
    }
    contributionType = contributionTypeRaw as ForgeContributionType
  }
  const allowedFields = DRAFT_FIELDS_BY_TYPE[contributionType]
  for (const key of Object.keys(draft)) {
    if (!allowedFields.includes(key)) {
      fail('FORGE_UNGENERATABLE', `Unknown draft field for ${contributionType}: ${key}`)
    }
  }
  const templateRaw = draft.template
  let template: string
  if (templateRaw === undefined) {
    if (contributionType !== 'module') {
      fail('FORGE_UNGENERATABLE', `Draft template is required for contributionType ${contributionType}`)
    }
    template = 'records'
  } else {
    if (typeof templateRaw !== 'string' || !FORGE_TEMPLATES_BY_TYPE[contributionType].includes(templateRaw)) {
      fail('FORGE_UNGENERATABLE', `Unknown template '${String(templateRaw)}' for contributionType ${contributionType}`)
    }
    template = templateRaw
  }
  const moduleId = draft.moduleId
  if (typeof moduleId !== 'string' || !MODULE_ID.test(moduleId)) {
    fail('FORGE_UNGENERATABLE', 'Draft moduleId must be a lowercase reverse-domain identifier')
  }
  const version = draft.version
  if (typeof version !== 'string' || !SEMVER.test(version)) {
    fail('FORGE_UNGENERATABLE', 'Draft version must be semantic (x.y.z)')
  }
  const name = draft.name
  if (typeof name !== 'string' || name.length < 1 || name.length > 120) {
    fail('FORGE_UNGENERATABLE', 'Draft name must be 1..120 characters')
  }
  const description = draft.description
  if (typeof description !== 'string' || description.length < 1 || description.length > 1000) {
    fail('FORGE_UNGENERATABLE', 'Draft description must be 1..1000 characters')
  }

  // Permissions are polymorphic by type (design §1): module/plugin carry
  // {permission, reason} entries; panels and games declare none (an
  // empty array); extensions carry MV3 permission strings.
  let permissions: ForgeDraftPermission[] = []
  let browserPermissions: string[] | undefined
  if (contributionType === 'extension') {
    // Stored (parsed) drafts carry browserPermissions alongside an empty
    // permissions array; raw drafts carry the MV3 strings in permissions.
    const rawPermissions = (draft as Record<string, unknown>).browserPermissions ?? draft.permissions
    if (!Array.isArray(rawPermissions)) fail('FORGE_UNGENERATABLE', 'Draft permissions must be an array of MV3 permission strings')
    browserPermissions = (rawPermissions as unknown[]).map((entry, index) => {
      if (typeof entry !== 'string' || !(FORGE_EXTENSION_MV3_PERMISSIONS as readonly string[]).includes(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft permissions[${index}] must be one of ${FORGE_EXTENSION_MV3_PERMISSIONS.join(', ')}`)
      }
      return entry
    })
    if (new Set(browserPermissions).size !== browserPermissions.length) fail('FORGE_UNGENERATABLE', 'Draft permissions must not repeat a permission')
  } else {
    if (!Array.isArray(draft.permissions)) {
      fail('FORGE_UNGENERATABLE', 'Draft permissions must be an array')
    }
    permissions = draft.permissions.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft permissions[${index}] must be an object`)
      }
      const {permission, reason} = entry as Record<string, unknown>
      if (typeof permission !== 'string' || !permission) {
        fail('FORGE_UNGENERATABLE', `Draft permissions[${index}].permission is required`)
      }
      if (typeof reason !== 'string' || reason.trim().length < 4 || reason.length > 300) {
        fail('FORGE_UNGENERATABLE', `Draft permissions[${index}].reason must be 4..300 characters`)
      }
      return {permission, reason}
    })
    const seenPermissions = new Set<string>()
    for (const {permission} of permissions) {
      if (seenPermissions.has(permission)) fail('FORGE_UNGENERATABLE', `Duplicate permission: ${permission}`)
      seenPermissions.add(permission)
    }
    if ((contributionType === 'panel' || contributionType === 'game') && permissions.length > 0) {
      fail('FORGE_UNGENERATABLE', `A ${contributionType} draft declares no permissions in v1; capabilities ride its bindings as scoped family grants`)
    }
  }

  let family: ForgeDraftFamily | undefined
  if (draft.family !== undefined) {
    if (!draft.family || typeof draft.family !== 'object' || Array.isArray(draft.family)) {
      fail('FORGE_UNGENERATABLE', 'Draft family must be an object {id, displayName}')
    }
    const familyRecord = draft.family as Record<string, unknown>
    for (const key of Object.keys(familyRecord)) {
      if (!['id', 'displayName'].includes(key)) fail('FORGE_UNGENERATABLE', `Unknown draft family field: ${key}`)
    }
    if (typeof familyRecord.id !== 'string' || !FAMILY_ID.test(familyRecord.id)) {
      fail('FORGE_UNGENERATABLE', 'Draft family.id must be a lowercase slug (a-z, 0-9, hyphens, starting with a letter)')
    }
    if (typeof familyRecord.displayName !== 'string' || familyRecord.displayName.length < 1 || familyRecord.displayName.length > 80) {
      fail('FORGE_UNGENERATABLE', 'Draft family.displayName must be 1..80 characters')
    }
    family = {id: familyRecord.id, displayName: familyRecord.displayName}
  }

  let bindings: ForgeDraftBinding[] | undefined
  if (draft.bindings !== undefined) {
    if (!Array.isArray(draft.bindings)) fail('FORGE_UNGENERATABLE', 'Draft bindings must be an array')
    bindings = draft.bindings.map((entry, index) => parseBinding(entry, index))
  }
  let grants: ForgeDraftGrant[] | undefined
  if (draft.grants !== undefined) {
    if (contributionType !== 'module') {
      fail('FORGE_UNGENERATABLE', 'Only a module draft declares grants (the mirror of bindings that point at it)')
    }
    if (!Array.isArray(draft.grants)) fail('FORGE_UNGENERATABLE', 'Draft grants must be an array')
    grants = draft.grants.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft grants[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!['collection', 'grantedTo', 'mode', 'via'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft grants[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.collection !== 'string' || !BINDING_COLLECTION.test(record.collection)) {
        fail('FORGE_UNGENERATABLE', `Draft grants[${index}].collection must be <ownerModuleId>.<collectionId>`)
      }
      if (typeof record.grantedTo !== 'string' || !MODULE_ID.test(record.grantedTo)) {
        fail('FORGE_UNGENERATABLE', `Draft grants[${index}].grantedTo must be a contribution id`)
      }
      if (record.mode !== 'read' && record.mode !== 'write') {
        fail('FORGE_UNGENERATABLE', `Draft grants[${index}].mode must be 'read' or 'write'`)
      }
      if (record.via !== 'records' && record.via !== 'function' && record.via !== 'action') {
        fail('FORGE_UNGENERATABLE', `Draft grants[${index}].via must be 'records', 'function' or 'action'`)
      }
      if (record.mode === 'write' && record.via === 'records') {
        fail('FORGE_UNGENERATABLE', `Draft grants[${index}] cannot grant a write via records (writes go through a function or an action)`)
      }
      return {
        collection: record.collection as string,
        grantedTo: record.grantedTo as string,
        mode: record.mode as 'read' | 'write',
        via: record.via as 'records' | 'function' | 'action',
      }
    })
    const seenGrants = new Set<string>()
    for (const grant of grants) {
      const key = `${grant.collection}|${grant.grantedTo}|${grant.mode}|${grant.via}`
      if (seenGrants.has(key)) fail('FORGE_UNGENERATABLE', `Duplicate grant: ${key}`)
      seenGrants.add(key)
    }
  }
  let links: ForgeDraftLink[] | undefined
  if (draft.links !== undefined) {
    if (!Array.isArray(draft.links)) fail('FORGE_UNGENERATABLE', 'Draft links must be an array')
    links = draft.links.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft links[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!['target', 'route', 'label', 'context'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft links[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.target !== 'string' || !MODULE_ID.test(record.target)) {
        fail('FORGE_UNGENERATABLE', `Draft links[${index}].target must be a contribution id`)
      }
      if (typeof record.route !== 'string' || !isCanonicalForgeLinkRoute(record.target as string, record.route)) {
        fail('FORGE_UNGENERATABLE', `Draft links[${index}].route must be /module/${record.target as string} with optional plain local segments (no .., //, query, fragment or placeholders), at most 200 characters`)
      }
      if (typeof record.label !== 'string' || record.label.length < 1 || record.label.length > 80) {
        fail('FORGE_UNGENERATABLE', `Draft links[${index}].label must be 1..80 characters`)
      }
      let context: Record<string, string> | undefined
      if (record.context !== undefined) {
        if (!record.context || typeof record.context !== 'object' || Array.isArray(record.context)) {
          fail('FORGE_UNGENERATABLE', `Draft links[${index}].context must be an object`)
        }
        context = {}
        for (const [key, value] of Object.entries(record.context as Record<string, unknown>)) {
          if (!CONTEXT_KEY.test(key)) fail('FORGE_UNGENERATABLE', `Draft links[${index}].context key '${key}' must be a lowercase identifier`)
          // Links are templates, not bookmarks: a literal record id fails;
          // only {placeholder} references are allowed.
          if (typeof value !== 'string' || !PLACEHOLDER.test(value)) {
            fail('FORGE_UNGENERATABLE', `Draft links[${index}].context.${key} must be a {placeholder} reference, not a literal`)
          }
          context[key] = value
        }
      }
      return {
        target: record.target as string,
        route: record.route as string,
        label: record.label as string,
        ...(context !== undefined ? {context} : {}),
      }
    })
  }
  let sourceRepository: string | undefined
  if (draft.sourceRepository !== undefined) {
    if (typeof draft.sourceRepository !== 'string' || !SOURCE_REPOSITORY.test(draft.sourceRepository)) {
      fail('FORGE_UNGENERATABLE', 'Draft sourceRepository must be a first-party repo (modula-mod/<name>)')
    }
    sourceRepository = draft.sourceRepository
  }
  let sourceCommit: string | undefined
  if (draft.sourceCommit !== undefined) {
    if (typeof draft.sourceCommit !== 'string' || !/^[0-9a-f]{40}$/.test(draft.sourceCommit)) {
      fail('FORGE_UNGENERATABLE', 'Draft sourceCommit must be an exact lowercase 40-character Git commit')
    }
    sourceCommit = draft.sourceCommit
  }

  // Per-type fields, parsed by the type's own parser below.
  const perType = parsePerTypeFields(contributionType, template, draft, moduleId, permissions, bindings)

  return {
    moduleId, version, name, description, permissions,
    ...(browserPermissions !== undefined ? {browserPermissions} : {}),
    contributionType, template,
    ...(family !== undefined ? {family} : {}),
    ...(bindings !== undefined ? {bindings} : {}),
    ...(grants !== undefined ? {grants} : {}),
    ...(links !== undefined ? {links} : {}),
    ...(sourceRepository !== undefined ? {sourceRepository} : {}),
    ...(sourceCommit !== undefined ? {sourceCommit} : {}),
    ...perType,
  }
}

function parseBinding(entry: unknown, index: number): ForgeDraftBinding {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    fail('FORGE_UNGENERATABLE', `Draft bindings[${index}] must be an object`)
  }
  const record = entry as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!['collection', 'mode', 'via', 'functionId', 'actionId', 'capabilities'].includes(key)) {
      fail('FORGE_UNGENERATABLE', `Draft bindings[${index}] has unknown field: ${key}`)
    }
  }
  if (typeof record.collection !== 'string' || !BINDING_COLLECTION.test(record.collection)) {
    fail('FORGE_UNGENERATABLE', `Draft bindings[${index}].collection must be <ownerModuleId>.<collectionId>`)
  }
  if (record.mode !== 'read' && record.mode !== 'write') {
    fail('FORGE_UNGENERATABLE', `Draft bindings[${index}].mode must be 'read' or 'write'`)
  }
  if (record.via !== 'records' && record.via !== 'function' && record.via !== 'action') {
    fail('FORGE_UNGENERATABLE', `Draft bindings[${index}].via must be 'records', 'function' or 'action'`)
  }
  // A write never rides a direct record read: writes go through a
  // function or a governed action (design §2.2).
  if (record.mode === 'write' && record.via === 'records') {
    fail('FORGE_UNGENERATABLE', `Draft bindings[${index}] cannot write via records (writes go through a function or an action)`)
  }
  if (record.via === 'function' && (typeof record.functionId !== 'string' || !LOCAL_ID.test(record.functionId))) {
    fail('FORGE_UNGENERATABLE', `Draft bindings[${index}].functionId is required when via is 'function'`)
  }
  if (record.via === 'action' && (typeof record.actionId !== 'string' || !LOCAL_ID.test(record.actionId))) {
    fail('FORGE_UNGENERATABLE', `Draft bindings[${index}].actionId is required when via is 'action'`)
  }
  if (record.via !== 'function' && record.functionId !== undefined) {
    fail('FORGE_UNGENERATABLE', `Draft bindings[${index}].functionId is only allowed when via is 'function'`)
  }
  if (record.via !== 'action' && record.actionId !== undefined) {
    fail('FORGE_UNGENERATABLE', `Draft bindings[${index}].actionId is only allowed when via is 'action'`)
  }
  if (!Array.isArray(record.capabilities) || record.capabilities.length < 1) {
    fail('FORGE_UNGENERATABLE', `Draft bindings[${index}].capabilities must be a non-empty array`)
  }
  const capabilities = (record.capabilities as unknown[]).map(cap => {
    if (typeof cap !== 'string' || (cap !== 'records.read' && cap !== 'records.write')) {
      fail('FORGE_UNGENERATABLE', `Draft bindings[${index}].capabilities must be records.read / records.write in v1`)
    }
    return cap as string
  })
  if (record.mode === 'read' && capabilities.includes('records.write')) {
    fail('FORGE_UNGENERATABLE', `Draft bindings[${index}] declares a read binding with a write capability`)
  }
  if (record.mode === 'write' && !capabilities.includes('records.write')) {
    fail('FORGE_UNGENERATABLE', `Draft bindings[${index}] declares a write binding without the records.write capability`)
  }
  return {
    collection: record.collection as string,
    mode: record.mode as 'read' | 'write',
    via: record.via as 'records' | 'function' | 'action',
    ...(record.functionId !== undefined ? {functionId: record.functionId as string} : {}),
    ...(record.actionId !== undefined ? {actionId: record.actionId as string} : {}),
    capabilities,
  }
}

function parseField(entry: unknown, path: string): ForgeDraftField {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    fail('FORGE_UNGENERATABLE', `${path} must be an object`)
  }
  const record = entry as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!['name', 'type', 'required', 'enumValues', 'maxLength'].includes(key)) {
      fail('FORGE_UNGENERATABLE', `${path} has unknown field: ${key}`)
    }
  }
  if (typeof record.name !== 'string' || !LOCAL_ID.test(record.name)) {
    fail('FORGE_UNGENERATABLE', `${path}.name must be a local lowercase identifier`)
  }
  // No secrets, keys, or credentials in any draft field (design §1.6).
  if (SECRET_FIELD_NAME.test(record.name)) {
    fail('FORGE_UNGENERATABLE', `${path}.name '${record.name}' looks like a credential field; drafts never carry secrets`)
  }
  if (!['string', 'number', 'boolean', 'date', 'enum'].includes(record.type as string)) {
    fail('FORGE_UNGENERATABLE', `${path}.type must be string, number, boolean, date or enum`)
  }
  if (record.required !== undefined && typeof record.required !== 'boolean') {
    fail('FORGE_UNGENERATABLE', `${path}.required must be a boolean`)
  }
  let enumValues: string[] | undefined
  if (record.type === 'enum') {
    if (!Array.isArray(record.enumValues) || record.enumValues.length < 2 || record.enumValues.length > 20) {
      fail('FORGE_UNGENERATABLE', `${path}.enumValues must be 2..20 values for an enum field`)
    }
    enumValues = (record.enumValues as unknown[]).map(value => {
      if (typeof value !== 'string' || value.length < 1 || value.length > 80) {
        fail('FORGE_UNGENERATABLE', `${path}.enumValues entries must be 1..80 character strings`)
      }
      return value as string
    })
    if (new Set(enumValues).size !== enumValues.length) fail('FORGE_UNGENERATABLE', `${path}.enumValues must not repeat a value`)
  } else if (record.enumValues !== undefined) {
    fail('FORGE_UNGENERATABLE', `${path}.enumValues is only allowed for enum fields`)
  }
  let maxLength: number | undefined
  if (record.maxLength !== undefined) {
    if (typeof record.maxLength !== 'number' || !Number.isInteger(record.maxLength) || record.maxLength < 1 || record.maxLength > 100000) {
      fail('FORGE_UNGENERATABLE', `${path}.maxLength must be an integer 1..100000`)
    }
    maxLength = record.maxLength
  }
  return {
    name: record.name as string,
    type: record.type as ForgeDraftField['type'],
    ...(record.required !== undefined ? {required: record.required as boolean} : {}),
    ...(enumValues !== undefined ? {enumValues} : {}),
    ...(maxLength !== undefined ? {maxLength} : {}),
  }
}

function parseCollections(draft: Record<string, unknown>): ForgeDraftCollection[] | undefined {
  if (draft.collections === undefined) return undefined
  if (!Array.isArray(draft.collections)) fail('FORGE_UNGENERATABLE', 'Draft collections must be an array')
  if (draft.collections.length > 12) fail('FORGE_UNGENERATABLE', 'Draft collections must be at most 12')
  const collections = draft.collections.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail('FORGE_UNGENERATABLE', `Draft collections[${index}] must be an object`)
    }
    const record = entry as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (!['id', 'title', 'fields'].includes(key)) {
        fail('FORGE_UNGENERATABLE', `Draft collections[${index}] has unknown field: ${key}`)
      }
    }
    if (typeof record.id !== 'string' || !LOCAL_ID.test(record.id)) {
      fail('FORGE_UNGENERATABLE', `Draft collections[${index}].id must be a local lowercase identifier`)
    }
    if (typeof record.title !== 'string' || record.title.length < 1 || record.title.length > 120) {
      fail('FORGE_UNGENERATABLE', `Draft collections[${index}].title must be 1..120 characters`)
    }
    let fields: ForgeDraftField[] | undefined
    if (record.fields !== undefined) {
      if (!Array.isArray(record.fields)) fail('FORGE_UNGENERATABLE', `Draft collections[${index}].fields must be an array`)
      if (record.fields.length > 40) fail('FORGE_UNGENERATABLE', `Draft collections[${index}].fields must be at most 40`)
      fields = record.fields.map((field, fieldIndex) => parseField(field, `Draft collections[${index}].fields[${fieldIndex}]`))
      const seen = new Set<string>()
      for (const field of fields) {
        if (field.name === 'id' || field.name === 'title') {
          fail('FORGE_UNGENERATABLE', `Draft collections[${index}].fields must not redeclare '${field.name}' (always present)`)
        }
        if (seen.has(field.name)) fail('FORGE_UNGENERATABLE', `Duplicate field in collections[${index}]: ${field.name}`)
        seen.add(field.name)
      }
    }
    return {id: record.id as string, title: record.title as string, ...(fields !== undefined ? {fields} : {})}
  })
  const seen = new Set<string>()
  for (const {id} of collections) {
    if (seen.has(id)) fail('FORGE_UNGENERATABLE', `Duplicate collection: ${id}`)
    seen.add(id)
  }
  return collections
}

function parseFunctions(draft: Record<string, unknown>, opts: {serverOnly?: boolean} = {}): ForgeDraftFunction[] | undefined {
  if (draft.functions === undefined) return undefined
  if (!Array.isArray(draft.functions)) fail('FORGE_UNGENERATABLE', 'Draft functions must be an array')
  const functions = draft.functions.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail('FORGE_UNGENERATABLE', `Draft functions[${index}] must be an object`)
    }
    const record = entry as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (!['id', 'title', 'executionMode', 'mutating', 'capabilities'].includes(key)) {
        fail('FORGE_UNGENERATABLE', `Draft functions[${index}] has unknown field: ${key}`)
      }
    }
    if (typeof record.id !== 'string' || !LOCAL_ID.test(record.id)) {
      fail('FORGE_UNGENERATABLE', `Draft functions[${index}].id must be a local lowercase identifier`)
    }
    if (typeof record.title !== 'string' || record.title.length < 1 || record.title.length > 120) {
      fail('FORGE_UNGENERATABLE', `Draft functions[${index}].title must be 1..120 characters`)
    }
    if (record.executionMode !== 'host' && record.executionMode !== 'server') {
      fail(
        'FORGE_UNGENERATABLE',
        `Draft functions[${index}].executionMode must be 'host' or 'server' (remote is disabled by default, community is unsupported)`,
      )
    }
    if (opts.serverOnly && record.executionMode !== 'server') {
      fail('FORGE_UNGENERATABLE', `Draft functions[${index}].executionMode must be 'server' for a plugin`)
    }
    if (typeof record.mutating !== 'boolean') {
      fail('FORGE_UNGENERATABLE', `Draft functions[${index}].mutating must be a boolean`)
    }
    if (record.capabilities !== undefined) {
      if (!Array.isArray(record.capabilities) || record.capabilities.some(cap => typeof cap !== 'string')) {
        fail('FORGE_UNGENERATABLE', `Draft functions[${index}].capabilities must be an array of permission strings`)
      }
    }
    return {
      id: record.id as string,
      title: record.title as string,
      executionMode: record.executionMode as 'host' | 'server',
      mutating: record.mutating as boolean,
      capabilities: record.capabilities as string[] | undefined,
    }
  })
  const seen = new Set<string>()
  for (const {id} of functions) {
    if (seen.has(id)) fail('FORGE_UNGENERATABLE', `Duplicate function: ${id}`)
    seen.add(id)
  }
  return functions
}

function parseBlocks(blocks: unknown, kinds: Set<string>, path: string, max: number): ForgeDraftBlock[] | undefined {
  if (blocks === undefined) return undefined
  if (!Array.isArray(blocks)) fail('FORGE_UNGENERATABLE', `${path} must be an array`)
  if (blocks.length > max) fail('FORGE_UNGENERATABLE', `${path} must be at most ${max} blocks`)
  return blocks.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail('FORGE_UNGENERATABLE', `${path}[${index}] must be an object`)
    }
    const record = entry as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (!['kind', 'label', 'props'].includes(key)) {
        fail('FORGE_UNGENERATABLE', `${path}[${index}] has unknown field: ${key}`)
      }
    }
    if (typeof record.kind !== 'string' || !kinds.has(record.kind)) {
      fail('FORGE_UNGENERATABLE', `${path}[${index}].kind '${String(record.kind)}' is not in the palette for this type`)
    }
    if (record.label !== undefined && (typeof record.label !== 'string' || record.label.length < 1 || record.label.length > 120)) {
      fail('FORGE_UNGENERATABLE', `${path}[${index}].label must be 1..120 characters`)
    }
    let props: Record<string, string> | undefined
    if (record.props !== undefined) {
      if (!record.props || typeof record.props !== 'object' || Array.isArray(record.props)) {
        fail('FORGE_UNGENERATABLE', `${path}[${index}].props must be an object of plain strings`)
      }
      props = {}
      for (const [key, value] of Object.entries(record.props as Record<string, unknown>)) {
        if (typeof value !== 'string') fail('FORGE_UNGENERATABLE', `${path}[${index}].props.${key} must be a plain string`)
        props[key] = value
      }
    }
    return {
      kind: record.kind as string,
      ...(record.label !== undefined ? {label: record.label as string} : {}),
      ...(props !== undefined ? {props} : {}),
    }
  })
}

/** Plugin template metadata: the template's mutating action and its side-effect-free functions. */
const PLUGIN_TEMPLATE_ACTIONS: Record<string, {actionId: string | null; functions: string[]}> = {
  'auto-tag': {actionId: 'apply-tags', functions: ['preview-tags', 'dry-run-tags', 'suggest-tags', 'validate-rules']},
  'audit-trail': {actionId: 'append-audit', functions: ['preview-audit']},
  'duplicate-guard': {actionId: 'handle-duplicate', functions: ['check-duplicate']},
  digest: {actionId: null, functions: ['compose-digest']},
  archive: {actionId: 'archive-records', functions: ['preview-archive']},
}

function parsePerTypeFields(
  contributionType: ForgeContributionType,
  template: string,
  draft: Record<string, unknown>,
  moduleId: string,
  permissions: ForgeDraftPermission[],
  bindings: ForgeDraftBinding[] | undefined,
): Record<string, unknown> {
  if (contributionType === 'module') return parseModuleFields(template, draft, moduleId, permissions)
  if (contributionType === 'panel') return parsePanelFields(template, draft)
  if (contributionType === 'game') return parseGameFields(template, draft)
  if (contributionType === 'plugin') return parsePluginFields(template, draft)
  if (contributionType === 'tool') return parseToolFields(template, draft, moduleId, permissions, bindings)
  return parseExtensionFields(template, draft)
}

function parseExtensionPoints(value: unknown, moduleId: string): ForgeDraftExtensionPoint[] {
  if (!Array.isArray(value)) fail('FORGE_UNGENERATABLE', 'Draft extensionPoints must be an array')
  if (value.length > 24) fail('FORGE_UNGENERATABLE', 'Draft extensionPoints must be at most 24 points')
  const seen = new Set<string>()
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail('FORGE_UNGENERATABLE', `Draft extensionPoints[${index}] must be an object`)
    }
    const record = entry as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (!['id', 'title', 'contributionKinds', 'requiredCapability', 'maxContributions'].includes(key)) {
        fail('FORGE_UNGENERATABLE', `Draft extensionPoints[${index}] has unknown field: ${key}`)
      }
    }
    if (typeof record.id !== 'string' || !record.id.startsWith(`${moduleId}.`)) {
      fail('FORGE_UNGENERATABLE', `Draft extensionPoints[${index}].id must start with ${moduleId}.`)
    }
    if (seen.has(record.id)) fail('FORGE_UNGENERATABLE', `Duplicate extension point: ${record.id}`)
    seen.add(record.id)
    if (record.title !== undefined && (typeof record.title !== 'string' || record.title.length < 1 || record.title.length > 80)) {
      fail('FORGE_UNGENERATABLE', `Draft extensionPoints[${index}].title must be 1..80 characters`)
    }
    if (!Array.isArray(record.contributionKinds) || record.contributionKinds.length < 1) {
      fail('FORGE_UNGENERATABLE', `Draft extensionPoints[${index}].contributionKinds must be a non-empty array`)
    }
    const contributionKinds = (record.contributionKinds as unknown[]).map(kind => {
      if (typeof kind !== 'string' || !(TOOL_CONTRIBUTION_KINDS as readonly string[]).includes(kind)) {
        fail('FORGE_UNGENERATABLE', `Draft extensionPoints[${index}].contributionKinds must be one of ${TOOL_CONTRIBUTION_KINDS.join(', ')}`)
      }
      return kind
    })
    if (new Set(contributionKinds).size !== contributionKinds.length) fail('FORGE_UNGENERATABLE', `Draft extensionPoints[${index}].contributionKinds must not repeat a kind`)
    if (record.requiredCapability !== undefined && (typeof record.requiredCapability !== 'string' || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/.test(record.requiredCapability))) {
      fail('FORGE_UNGENERATABLE', `Draft extensionPoints[${index}].requiredCapability must be a lowercase dotted contract id`)
    }
    if (record.maxContributions !== undefined && (typeof record.maxContributions !== 'number' || !Number.isInteger(record.maxContributions) || record.maxContributions < 1 || record.maxContributions > 100)) {
      fail('FORGE_UNGENERATABLE', `Draft extensionPoints[${index}].maxContributions must be an integer 1..100`)
    }
    return {
      id: record.id as string,
      ...(record.title !== undefined ? {title: record.title as string} : {}),
      contributionKinds,
      ...(record.requiredCapability !== undefined ? {requiredCapability: record.requiredCapability as string} : {}),
      ...(record.maxContributions !== undefined ? {maxContributions: record.maxContributions as number} : {}),
    }
  })
}

function parseModuleFields(template: string, draft: Record<string, unknown>, moduleId: string, permissions: ForgeDraftPermission[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const collections = parseCollections(draft)
  if (collections !== undefined) out.collections = collections
  const functions = parseFunctions(draft)
  if (functions !== undefined) out.functions = functions

  if (template === 'basic' && collections !== undefined && collections.length > 0) {
    fail('FORGE_UNGENERATABLE', 'Template basic has no collections; use records, dashboard, document or intelligence')
  }
  if (template === 'document') {
    if (!collections || collections.length !== 1) {
      fail('FORGE_UNGENERATABLE', 'Template document requires exactly one collection')
    }
    const body = collections[0]!.fields?.find(field => field.name === 'body')
    if (!body || body.type !== 'string') {
      fail('FORGE_UNGENERATABLE', 'Template document requires its single collection to declare a body field of type string')
    }
  }
  if (template === 'intelligence') {
    if (!functions || !functions.some(fn => fn.executionMode === 'server')) {
      fail('FORGE_UNGENERATABLE', 'Template intelligence requires at least one server function')
    }
  }
  // Grants mirror bindings that point at this module: the collection must
  // be one this module declares, and the grantee must be someone else.
  if (Array.isArray(draft.grants)) {
    for (const grant of draft.grants as Array<{collection: string; grantedTo: string}>) {
      const ownerPrefix = `${moduleId}.`
      if (!grant.collection.startsWith(ownerPrefix)) {
        fail('FORGE_UNGENERATABLE', `Grant collection ${grant.collection} is not owned by this module (${moduleId})`)
      }
      const collectionId = grant.collection.slice(ownerPrefix.length)
      if (!collections?.some(collection => collection.id === collectionId)) {
        fail('FORGE_UNGENERATABLE', `Grant collection ${grant.collection} is not declared by this module`)
      }
      if (grant.grantedTo === moduleId) {
        fail('FORGE_UNGENERATABLE', 'A module cannot grant a collection to itself')
      }
    }
  }

  if (draft.extensionPoints !== undefined) {
    out.extensionPoints = parseExtensionPoints(draft.extensionPoints, moduleId)
  }
  if (draft.blocks !== undefined) {
    if (template !== 'basic') {
      fail('FORGE_UNGENERATABLE', 'Draft blocks are only allowed on the basic template')
    }
    out.blocks = parseBlocks(draft.blocks, MODULE_BLOCK_KINDS, 'Draft blocks', 24)
  }
  if (draft.dashboard !== undefined) {
    if (!draft.dashboard || typeof draft.dashboard !== 'object' || Array.isArray(draft.dashboard)) {
      fail('FORGE_UNGENERATABLE', 'Draft dashboard must be an object {cards}')
    }
    const dashboardRecord = draft.dashboard as Record<string, unknown>
    for (const key of Object.keys(dashboardRecord)) {
      if (key !== 'cards') fail('FORGE_UNGENERATABLE', `Draft dashboard has unknown field: ${key}`)
    }
    if (!Array.isArray(dashboardRecord.cards) || dashboardRecord.cards.length < 1 || dashboardRecord.cards.length > 8) {
      fail('FORGE_UNGENERATABLE', 'Draft dashboard.cards must be 1..8 cards')
    }
    const cards = (dashboardRecord.cards as unknown[]).map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft dashboard.cards[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!['collection', 'aggregate', 'field', 'title'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft dashboard.cards[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.collection !== 'string' || !LOCAL_ID.test(record.collection)) {
        fail('FORGE_UNGENERATABLE', `Draft dashboard.cards[${index}].collection must be a local lowercase identifier`)
      }
      const collection = collections?.find(candidate => candidate.id === record.collection)
      if (!collection) {
        fail('FORGE_UNGENERATABLE', `Draft dashboard.cards[${index}].collection '${String(record.collection)}' is not declared by this module`)
      }
      if (record.aggregate !== 'count' && record.aggregate !== 'sum' && record.aggregate !== 'latest') {
        fail('FORGE_UNGENERATABLE', `Draft dashboard.cards[${index}].aggregate must be count, sum or latest`)
      }
      if (record.aggregate === 'sum') {
        if (typeof record.field !== 'string' || !collection.fields?.some(field => field.name === record.field && field.type === 'number')) {
          fail('FORGE_UNGENERATABLE', `Draft dashboard.cards[${index}].field must name a numeric field of collection '${record.collection}' for a sum card`)
        }
      } else if (record.field !== undefined && !collection.fields?.some(field => field.name === record.field)) {
        fail('FORGE_UNGENERATABLE', `Draft dashboard.cards[${index}].field must name a field of collection '${record.collection}'`)
      }
      if (typeof record.title !== 'string' || record.title.length < 1 || record.title.length > 120) {
        fail('FORGE_UNGENERATABLE', `Draft dashboard.cards[${index}].title must be 1..120 characters`)
      }
      return {
        collection: record.collection as string,
        aggregate: record.aggregate as 'count' | 'sum' | 'latest',
        ...(record.field !== undefined ? {field: record.field as string} : {}),
        title: record.title as string,
      }
    })
    out.dashboard = {cards}
  }
  if (template === 'dashboard' && out.dashboard === undefined) {
    fail('FORGE_UNGENERATABLE', 'Template dashboard requires dashboard.cards')
  }
  if (draft.scoring !== undefined) {
    if (template !== 'intelligence') {
      fail('FORGE_UNGENERATABLE', 'Draft scoring is only allowed on the intelligence template')
    }
    if (!draft.scoring || typeof draft.scoring !== 'object' || Array.isArray(draft.scoring)) {
      fail('FORGE_UNGENERATABLE', 'Draft scoring must be an object {field, rules}')
    }
    const scoringRecord = draft.scoring as Record<string, unknown>
    for (const key of Object.keys(scoringRecord)) {
      if (!['field', 'rules', 'suggest'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft scoring has unknown field: ${key}`)
    }
    const allFields = new Set((collections ?? []).flatMap(collection => (collection.fields ?? []).map(field => field.name)))
    if (typeof scoringRecord.field !== 'string' || !LOCAL_ID.test(scoringRecord.field) || !allFields.has(scoringRecord.field)) {
      fail('FORGE_UNGENERATABLE', 'Draft scoring.field must name a field declared by one of this module\'s collections')
    }
    if (!Array.isArray(scoringRecord.rules) || scoringRecord.rules.length < 1 || scoringRecord.rules.length > 20) {
      fail('FORGE_UNGENERATABLE', 'Draft scoring.rules must be 1..20 rules')
    }
    if (scoringRecord.suggest !== undefined && typeof scoringRecord.suggest !== 'boolean') {
      fail('FORGE_UNGENERATABLE', 'Draft scoring.suggest must be a boolean')
    }
    const rules = (scoringRecord.rules as unknown[]).map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft scoring.rules[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!['when', 'weight'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft scoring.rules[${index}] has unknown field: ${key}`)
      }
      if (!record.when || typeof record.when !== 'object' || Array.isArray(record.when)) {
        fail('FORGE_UNGENERATABLE', `Draft scoring.rules[${index}].when must be an object {field, equals}`)
      }
      const when = record.when as Record<string, unknown>
      for (const key of Object.keys(when)) {
        if (!['field', 'equals'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft scoring.rules[${index}].when has unknown field: ${key}`)
      }
      if (typeof when.field !== 'string' || !allFields.has(when.field)) {
        fail('FORGE_UNGENERATABLE', `Draft scoring.rules[${index}].when.field must name a field declared by one of this module's collections`)
      }
      if (typeof when.equals !== 'string' && typeof when.equals !== 'number' && typeof when.equals !== 'boolean') {
        fail('FORGE_UNGENERATABLE', `Draft scoring.rules[${index}].when.equals must be a string, number or boolean`)
      }
      if (typeof record.weight !== 'number' || !Number.isFinite(record.weight) || record.weight < -100 || record.weight > 100) {
        fail('FORGE_UNGENERATABLE', `Draft scoring.rules[${index}].weight must be a number -100..100`)
      }
      return {when: {field: when.field as string, equals: when.equals as string | number | boolean}, weight: record.weight as number}
    })
    out.scoring = {field: scoringRecord.field as string, rules, ...(scoringRecord.suggest !== undefined ? {suggest: scoringRecord.suggest as boolean} : {})}
  }

  // Newsroom editors (v5, unchanged).
  if (draft.newsroom !== undefined) {
    if (!Array.isArray(draft.newsroom)) fail('FORGE_UNGENERATABLE', 'Draft newsroom must be an array')
    const newsroom = draft.newsroom.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!['id', 'title', 'description', 'platforms', 'enabledByDefault', 'editorId', 'kind', 'audience', 'blocks'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.editorId !== 'string' || record.editorId.length > 80 || !LOCAL_ID.test(record.editorId)) {
        fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}].editorId must be a lowercase slug (a-z, 0-9, hyphens), at most 80 characters`)
      }
      const derivedId = `${moduleId}.newsroom.${record.editorId}`
      if (record.id !== undefined && (typeof record.id !== 'string' || record.id !== derivedId)) {
        fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}].id must be ${derivedId}`)
      }
      if (typeof record.title !== 'string' || record.title.length < 1 || record.title.length > 120) {
        fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}].title must be 1..120 characters`)
      }
      if (record.description !== undefined && (typeof record.description !== 'string' || record.description.length < 1 || record.description.length > 1000)) {
        fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}].description must be 1..1000 characters`)
      }
      if (record.platforms !== undefined) {
        if (
          !Array.isArray(record.platforms) ||
          record.platforms.length < 1 ||
          record.platforms.length > 5 ||
          record.platforms.some(platform => typeof platform !== 'string' || !NEWSROOM_PLATFORMS.has(platform))
        ) {
          fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}].platforms must be 1..5 of ios, android, web, desktop, server`)
        }
      }
      if (record.enabledByDefault !== undefined && typeof record.enabledByDefault !== 'boolean') {
        fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}].enabledByDefault must be a boolean`)
      }
      if (record.kind !== 'announcement' && record.kind !== 'release-note' && record.kind !== 'paper') {
        fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}].kind must be announcement, release-note or paper`)
      }
      if (record.audience !== 'module-installers' && record.audience !== 'everyone' && record.audience !== 'test-group') {
        fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}].audience must be module-installers, everyone or test-group`)
      }
      if (!Array.isArray(record.blocks) || record.blocks.length < 1 || record.blocks.length > 6) {
        fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}].blocks must be 1..6 blocks`)
      }
      const seenBlocks = new Set<string>()
      for (const block of record.blocks) {
        if (typeof block !== 'string' || !NEWSROOM_BLOCKS.has(block)) {
          fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}] has unknown block: ${String(block)}`)
        }
        if (seenBlocks.has(block)) fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}] has duplicate block: ${block}`)
        seenBlocks.add(block)
      }
      return {
        ...(record.id !== undefined ? {id: record.id as string} : {}),
        title: record.title as string,
        ...(record.description !== undefined ? {description: record.description as string} : {}),
        ...(record.platforms !== undefined ? {platforms: record.platforms as GreenfieldModulePlatform[]} : {}),
        ...(record.enabledByDefault !== undefined ? {enabledByDefault: record.enabledByDefault as boolean} : {}),
        editorId: record.editorId as string,
        kind: record.kind as ForgeDraftNewsroomEditor['kind'],
        audience: record.audience as ForgeDraftNewsroomEditor['audience'],
        blocks: [...(record.blocks as string[])] as ForgeDraftNewsroomEditor['blocks'],
      }
    })
    const seenEditorIds = new Set<string>()
    for (const {editorId} of newsroom) {
      if (seenEditorIds.has(editorId)) fail('FORGE_UNGENERATABLE', `Duplicate newsroom editorId: ${editorId}`)
      seenEditorIds.add(editorId)
    }
    out.newsroom = newsroom
  }

  // Browser extensions (v5, unchanged).
  if (draft.browserExtensions !== undefined) {
    if (!Array.isArray(draft.browserExtensions)) fail('FORGE_UNGENERATABLE', 'Draft browserExtensions must be an array')
    if (draft.browserExtensions.length > 1) {
      fail('FORGE_UNGENERATABLE', 'Forge v1 supports a single browser extension per module; declare additional extensions as separate modules')
    }
    out.browserExtensions = draft.browserExtensions.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft browserExtensions[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!['id', 'title', 'description', 'platforms', 'enabledByDefault', 'extensionId', 'matches', 'blockRules', 'css', 'pageActions', 'reader'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft browserExtensions[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.extensionId !== 'string' || record.extensionId.length > 80 || !LOCAL_ID.test(record.extensionId)) {
        fail('FORGE_UNGENERATABLE', `Draft browserExtensions[${index}].extensionId must be a lowercase slug (a-z, 0-9, hyphens), at most 80 characters`)
      }
      const derivedId = `${moduleId}.browser.${record.extensionId}`
      if (record.id !== undefined && (typeof record.id !== 'string' || record.id !== derivedId)) {
        fail('FORGE_UNGENERATABLE', `Draft browserExtensions[${index}].id must be ${derivedId}`)
      }
      if (typeof record.title !== 'string' || record.title.length < 1 || record.title.length > 120) {
        fail('FORGE_UNGENERATABLE', `Draft browserExtensions[${index}].title must be 1..120 characters`)
      }
      if (record.description !== undefined && (typeof record.description !== 'string' || record.description.length < 1 || record.description.length > 1000)) {
        fail('FORGE_UNGENERATABLE', `Draft browserExtensions[${index}].description must be 1..1000 characters`)
      }
      if (record.platforms !== undefined) {
        if (
          !Array.isArray(record.platforms) ||
          record.platforms.length < 1 ||
          record.platforms.length > 5 ||
          record.platforms.some(platform => typeof platform !== 'string' || !NEWSROOM_PLATFORMS.has(platform))
        ) {
          fail('FORGE_UNGENERATABLE', `Draft browserExtensions[${index}].platforms must be 1..5 of ios, android, web, desktop, server`)
        }
      }
      if (record.enabledByDefault !== undefined && typeof record.enabledByDefault !== 'boolean') {
        fail('FORGE_UNGENERATABLE', `Draft browserExtensions[${index}].enabledByDefault must be a boolean`)
      }
      const browserIssues: Array<{path: string; code: string; message: string}> = []
      validateBrowserExtensionDeclaration(
        {matches: record.matches, blockRules: record.blockRules, css: record.css, pageActions: record.pageActions, reader: record.reader},
        `browserExtensions[${index}]`,
        (path, code, message) => browserIssues.push({path, code, message}),
      )
      if (browserIssues.length > 0) {
        const first = browserIssues[0]!
        fail('FORGE_UNGENERATABLE', `Draft browserExtensions[${index}] ${first.code} at ${first.path}: ${first.message}`)
      }
      return {
        ...(record.id !== undefined ? {id: record.id as string} : {}),
        title: record.title as string,
        ...(record.description !== undefined ? {description: record.description as string} : {}),
        ...(record.platforms !== undefined ? {platforms: record.platforms as GreenfieldModulePlatform[]} : {}),
        ...(record.enabledByDefault !== undefined ? {enabledByDefault: record.enabledByDefault as boolean} : {}),
        extensionId: record.extensionId as string,
        matches: [...(record.matches as string[])],
        ...(record.blockRules !== undefined ? {blockRules: record.blockRules as unknown[]} : {}),
        ...(record.css !== undefined ? {css: record.css as string} : {}),
        ...(record.pageActions !== undefined ? {pageActions: record.pageActions as ForgeDraftPageAction[]} : {}),
        ...(record.reader !== undefined ? {reader: record.reader as ForgeDraftReaderTweaks} : {}),
      }
    })
  }

  if (draft.effects !== undefined) {
    if (!Array.isArray(draft.effects)) fail('FORGE_UNGENERATABLE', 'Draft effects must be an array')
    if (draft.effects.length > EFFECT_MAX_EFFECTS_PER_MODULE) {
      fail('FORGE_UNGENERATABLE', `A module declares at most ${EFFECT_MAX_EFFECTS_PER_MODULE} effects; declare additional effects as separate modules`)
    }
    // The effect spec rules live in the shared validator (effects.ts is
    // the single source of truth); the parser is the strict gate, like
    // the browserExtensions entry above. Only the definition fields are
    // kept, so a stored draft re-parses cleanly.
    const effects = draft.effects.map((entry, index) => {
      try {
        const validated = validateEffectDefinition(entry)
        return {
          effectId: validated.effectId,
          title: validated.title,
          description: validated.description,
          category: validated.category,
          spec: validated.spec,
          ...(validated.previewAssetUrl ? {previewAssetUrl: validated.previewAssetUrl} : {}),
          surfaces: [...validated.surfaces],
        }
      } catch (error) {
        fail('FORGE_UNGENERATABLE', `Draft effects[${index}]: ${(error as Error).message}`)
      }
    })
    const seenEffectIds = new Set<string>()
    for (const effect of effects) {
      if (seenEffectIds.has(effect.effectId)) fail('FORGE_UNGENERATABLE', `Duplicate effectId: ${effect.effectId}`)
      seenEffectIds.add(effect.effectId)
    }
    out.effects = effects
  }

  // Surfaces (v8): profile tabs, widgets, board surfaces, composer
  // panels. The strict parser lives in codegen-surfaces.ts.
  Object.assign(out, parseModuleSurfaces(draft, permissions))

  // Opening experience (v5, unchanged).
  if (draft.opening !== undefined) {
    const openingIssues: Array<{path: string; code: string; message: string}> = []
    validateOpening(
      draft.opening,
      'opening',
      (path, code, message) => openingIssues.push({path, code, message}),
      {manifestVersion: draft.version as string, declaredPermissions: permissions.map(({permission}) => permission)},
    )
    if (openingIssues.length > 0) {
      const first = openingIssues[0]!
      fail('FORGE_UNGENERATABLE', `Draft opening ${first.code} at ${first.path}: ${first.message}`)
    }
    out.opening = draft.opening as ForgeDraftOpening
  }
  // Monetisation declaration (§2.1): the field rules live in the manifest
  // package (single source of truth, shared with the manifest validator
  // and MPS ingest); the parser is the strict gate, mirroring the
  // browserExtensions entry above.
  if (draft.monetisation !== undefined) {
    const monetisationIssues: Array<{path: string; code: string; message: string}> = []
    validateGreenfieldModuleMonetisation(draft.monetisation, 'monetisation', (path, code, message) =>
      monetisationIssues.push({path, code, message}),
    )
    if (monetisationIssues.length > 0) {
      const first = monetisationIssues[0]!
      fail('FORGE_UNGENERATABLE', `Draft monetisation ${first.code} at ${first.path}: ${first.message}`)
    }
    out.monetisation = draft.monetisation as GreenfieldModuleMonetisation
  }
  // Product dependencies (module-dependencies DESIGN §2/§6): strict
  // per-entry validation, mirroring main's parser; duplicates refuse.
  if (draft.dependencies !== undefined) {
    if (!Array.isArray(draft.dependencies)) fail('FORGE_UNGENERATABLE', 'Draft dependencies must be an array')
    const dependencies = draft.dependencies.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft dependencies[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!['moduleId', 'versionRange', 'optional', 'reason'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft dependencies[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.moduleId !== 'string' || !MODULE_ID.test(record.moduleId)) {
        fail('FORGE_UNGENERATABLE', `Draft dependencies[${index}].moduleId must be a lowercase reverse-domain identifier`)
      }
      if (typeof record.versionRange !== 'string' || record.versionRange.length < 1 || record.versionRange.length > 100) {
        fail('FORGE_UNGENERATABLE', `Draft dependencies[${index}].versionRange must be 1..100 characters`)
      }
      if (record.optional !== undefined && typeof record.optional !== 'boolean') {
        fail('FORGE_UNGENERATABLE', `Draft dependencies[${index}].optional must be a boolean`)
      }
      if (record.reason !== undefined && (typeof record.reason !== 'string' || record.reason.length > 300)) {
        fail('FORGE_UNGENERATABLE', `Draft dependencies[${index}].reason must be at most 300 characters`)
      }
      return {
        moduleId: record.moduleId as string,
        versionRange: record.versionRange as string,
        ...(record.optional !== undefined ? {optional: record.optional as boolean} : {}),
        ...(record.reason !== undefined ? {reason: record.reason as string} : {}),
      }
    })
    const seenDependencies = new Set<string>()
    for (const dependency of dependencies) {
      if (seenDependencies.has(dependency.moduleId)) fail('FORGE_UNGENERATABLE', `Duplicate dependency: ${dependency.moduleId}`)
      seenDependencies.add(dependency.moduleId)
    }
    out.dependencies = dependencies
  }
  return out
}

function parseToolFields(
  template: string,
  draft: Record<string, unknown>,
  moduleId: string,
  permissions: ForgeDraftPermission[],
  bindings: ForgeDraftBinding[] | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  // Host: exactly one, required; a tool never hosts itself.
  if (!draft.host || typeof draft.host !== 'object' || Array.isArray(draft.host)) {
    fail('FORGE_UNGENERATABLE', 'Tool draft host is required: {moduleId, versionRange}')
  }
  const hostRecord = draft.host as Record<string, unknown>
  for (const key of Object.keys(hostRecord)) {
    if (!['moduleId', 'versionRange'].includes(key)) {
      fail('FORGE_UNGENERATABLE', `Draft host has unknown field: ${key}`)
    }
  }
  if (typeof hostRecord.moduleId !== 'string' || !MODULE_ID.test(hostRecord.moduleId)) {
    fail('FORGE_UNGENERATABLE', 'Draft host.moduleId must be a lowercase reverse-domain identifier')
  }
  if (hostRecord.moduleId === moduleId) {
    fail('FORGE_UNGENERATABLE', 'A tool cannot host itself')
  }
  if (typeof hostRecord.versionRange !== 'string' || !VERSION_RANGE.test(hostRecord.versionRange)) {
    fail('FORGE_UNGENERATABLE', 'Draft host.versionRange must be a version range')
  }
  const host: ForgeDraftToolHost = {moduleId: hostRecord.moduleId, versionRange: hostRecord.versionRange}
  out.host = host
  // Host capabilities: ai.generate@1 only in v1 (design §1.6).
  let hostCapabilities: ForgeDraftHostCapability[] = []
  if (draft.hostCapabilities !== undefined) {
    if (!Array.isArray(draft.hostCapabilities)) fail('FORGE_UNGENERATABLE', 'Draft hostCapabilities must be an array')
    if (draft.hostCapabilities.length > 8) fail('FORGE_UNGENERATABLE', 'Draft hostCapabilities must be at most 8 entries')
    hostCapabilities = draft.hostCapabilities.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft hostCapabilities[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!['id', 'version', 'required', 'fallback'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft hostCapabilities[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.id !== 'string' || !TOOL_HOST_CAPABILITY_ID_PATTERN.test(record.id)) {
        fail('FORGE_UNGENERATABLE', `Draft hostCapabilities[${index}].id must be a lowercase dotted contract id`)
      }
      if (!(TOOL_V1_HOST_CAPABILITIES as readonly string[]).includes(record.id)) {
        fail('FORGE_UNGENERATABLE', `Host capability ${record.id} is not available in v1 (only ai.generate)`)
      }
      if (typeof record.version !== 'string' || !/^[0-9]+$/.test(record.version)) {
        fail('FORGE_UNGENERATABLE', `Draft hostCapabilities[${index}].version must be a \"1\"-style version`)
      }
      if (typeof record.required !== 'boolean') {
        fail('FORGE_UNGENERATABLE', `Draft hostCapabilities[${index}].required must be a boolean`)
      }
      if (record.fallback !== undefined && typeof record.fallback !== 'string') {
        fail('FORGE_UNGENERATABLE', `Draft hostCapabilities[${index}].fallback must be a string`)
      }
      return {
        id: record.id,
        version: record.version,
        required: record.required,
        ...(record.fallback !== undefined ? {fallback: record.fallback} : {}),
      }
    })
  }
  if (template === 'ai-assistant') {
    const ai = hostCapabilities.find(c => c.id === 'ai.generate')
    if (!ai || ai.required !== true) fail('FORGE_UNGENERATABLE', 'ai-assistant requires ai.generate@1 with required: true')
  }
  if ((template === 'formatter' || template === 'automation') && hostCapabilities.length > 0) {
    fail('FORGE_UNGENERATABLE', `${template} declares no host capability`)
  }
  out.hostCapabilities = hostCapabilities
  // Contributions: 1..12, full namespaced ids, local action/function/view ids.
  if (!Array.isArray(draft.contributions) || draft.contributions.length < 1 || draft.contributions.length > 12) {
    fail('FORGE_UNGENERATABLE', 'Tool draft contributions must be 1..12 entries')
  }
  const contributionIds = new Set<string>()
  const actionTriples = new Set<string>()
  const contributions = draft.contributions.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail('FORGE_UNGENERATABLE', `Draft contributions[${index}] must be an object`)
    }
    const record = entry as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (!['id', 'title', 'kind', 'extensionPoint', 'actionId', 'functionId', 'viewId', 'requiredCapability', 'priority'].includes(key)) {
        fail('FORGE_UNGENERATABLE', `Draft contributions[${index}] has unknown field: ${key}`)
      }
    }
    if (typeof record.id !== 'string' || !record.id.startsWith(`${moduleId}.`)) {
      fail('FORGE_UNGENERATABLE', `Draft contributions[${index}].id must start with ${moduleId}.`)
    }
    if (contributionIds.has(record.id)) fail('FORGE_UNGENERATABLE', `Duplicate contribution id: ${record.id}`)
    contributionIds.add(record.id)
    if (typeof record.title !== 'string' || record.title.length < 1 || record.title.length > 80) {
      fail('FORGE_UNGENERATABLE', `Draft contributions[${index}].title must be 1..80 characters`)
    }
    if (typeof record.kind !== 'string' || !(TOOL_CONTRIBUTION_KINDS as readonly string[]).includes(record.kind)) {
      fail('FORGE_UNGENERATABLE', `Draft contributions[${index}].kind must be one of ${TOOL_CONTRIBUTION_KINDS.join(', ')}`)
    }
    if (typeof record.extensionPoint !== 'string' || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/.test(record.extensionPoint)) {
      fail('FORGE_UNGENERATABLE', `Draft contributions[${index}].extensionPoint must be a lowercase dotted contract id`)
    }
    if (record.actionId === undefined && record.functionId === undefined && record.viewId === undefined) {
      fail('FORGE_UNGENERATABLE', `Draft contributions[${index}] must declare at least one of actionId, functionId, viewId`)
    }
    for (const field of ['actionId', 'functionId', 'viewId'] as const) {
      if (record[field] !== undefined && (typeof record[field] !== 'string' || !LOCAL_ID.test(record[field] as string))) {
        fail('FORGE_UNGENERATABLE', `Draft contributions[${index}].${field} must be a local lowercase identifier`)
      }
    }
    if (record.actionId !== undefined) {
      const triple = `${record.extensionPoint}|${record.kind}|${record.actionId}`
      if (actionTriples.has(triple)) fail('FORGE_UNGENERATABLE', `Duplicate actionId ${String(record.actionId)} on ${String(record.extensionPoint)} ${String(record.kind)}`)
      actionTriples.add(triple)
    }
    if (record.requiredCapability !== undefined && (typeof record.requiredCapability !== 'string' || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/.test(record.requiredCapability))) {
      fail('FORGE_UNGENERATABLE', `Draft contributions[${index}].requiredCapability must be a lowercase dotted contract id`)
    }
    if (record.priority !== undefined && (typeof record.priority !== 'number' || !Number.isInteger(record.priority) || record.priority < 0)) {
      fail('FORGE_UNGENERATABLE', `Draft contributions[${index}].priority must be a non-negative integer`)
    }
    return {
      id: record.id as string,
      title: record.title as string,
      kind: record.kind as string,
      extensionPoint: record.extensionPoint as string,
      ...(record.actionId !== undefined ? {actionId: record.actionId as string} : {}),
      ...(record.functionId !== undefined ? {functionId: record.functionId as string} : {}),
      ...(record.viewId !== undefined ? {viewId: record.viewId as string} : {}),
      ...(record.requiredCapability !== undefined ? {requiredCapability: record.requiredCapability as string} : {}),
      ...(record.priority !== undefined ? {priority: record.priority as number} : {}),
    }
  })
  out.contributions = contributions
  if (template === 'automation') {
    if (contributions.length !== 1 || contributions[0]!.kind !== 'background.action') {
      fail('FORGE_UNGENERATABLE', 'Automation tools declare exactly one contribution of kind background.action')
    }
    if (draft.operations !== undefined) fail('FORGE_UNGENERATABLE', 'Automation tools declare rules, not operations')
    if (!Array.isArray(draft.rules) || draft.rules.length < 1 || draft.rules.length > 20) {
      fail('FORGE_UNGENERATABLE', 'Automation draft rules must be 1..20 entries')
    }
    const ruleIds = new Set<string>()
    out.rules = draft.rules.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!['id', 'event', 'match', 'action'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft rules[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.id !== 'string' || !LOCAL_ID.test(record.id)) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].id must be a local lowercase identifier`)
      }
      if (ruleIds.has(record.id)) fail('FORGE_UNGENERATABLE', `Duplicate rule id: ${record.id}`)
      ruleIds.add(record.id)
      if (typeof record.event !== 'string' || !/^[a-z][a-z0-9.]*$/.test(record.event)) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].event must be a lowercase dotted event type`)
      }
      if (!record.match || typeof record.match !== 'object' || Array.isArray(record.match)) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].match must be an object {field, pattern, kind}`)
      }
      const match = record.match as Record<string, unknown>
      for (const key of Object.keys(match)) {
        if (!['field', 'pattern', 'kind'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft rules[${index}].match has unknown field: ${key}`)
        }
      }
      if (typeof match.field !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(match.field)) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].match.field must be a field identifier`)
      }
      if (typeof match.pattern !== 'string' || match.pattern.length < 1) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].match.pattern must be a non-empty string`)
      }
      if (match.kind !== 'keyword' && match.kind !== 'equals') {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].match.kind must be keyword or equals`)
      }
      if (!record.action || typeof record.action !== 'object' || Array.isArray(record.action)) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].action must be an object {functionId, args?}`)
      }
      const action = record.action as Record<string, unknown>
      for (const key of Object.keys(action)) {
        if (!['functionId', 'args'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft rules[${index}].action has unknown field: ${key}`)
        }
      }
      if (typeof action.functionId !== 'string' || !LOCAL_ID.test(action.functionId)) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].action.functionId must be a local lowercase identifier`)
      }
      if (action.args !== undefined) {
        if (!action.args || typeof action.args !== 'object' || Array.isArray(action.args)) {
          fail('FORGE_UNGENERATABLE', `Draft rules[${index}].action.args must be an object of string values`)
        }
        for (const [argKey, argValue] of Object.entries(action.args as Record<string, unknown>)) {
          if (typeof argValue !== 'string') fail('FORGE_UNGENERATABLE', `Draft rules[${index}].action.args.${argKey} must be a string`)
        }
      }
      return {
        id: record.id as string,
        event: record.event as string,
        match: {field: match.field as string, pattern: match.pattern as string, kind: match.kind as 'keyword' | 'equals'},
        action: {
          functionId: action.functionId as string,
          ...(action.args !== undefined ? {args: {...(action.args as Record<string, string>)} } : {}),
        },
      }
    })
  } else {
    if (draft.rules !== undefined) fail('FORGE_UNGENERATABLE', 'Only automation tools declare rules')
    if (!Array.isArray(draft.operations) || draft.operations.length < 1 || draft.operations.length > 8) {
      fail('FORGE_UNGENERATABLE', `Tool draft operations must be 1..8 entries for template ${template}`)
    }
    const kinds = template === 'ai-assistant' ? TOOL_AI_OPERATION_KINDS : TOOL_FORMATTER_OPERATION_KINDS
    const operationIds = new Set<string>()
    out.operations = draft.operations.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft operations[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!['id', 'kind', 'contributionId', 'input', 'output', 'targetLanguage', 'tone'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft operations[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.id !== 'string' || !LOCAL_ID.test(record.id)) {
        fail('FORGE_UNGENERATABLE', `Draft operations[${index}].id must be a local lowercase identifier`)
      }
      if (operationIds.has(record.id)) fail('FORGE_UNGENERATABLE', `Duplicate operation id: ${record.id}`)
      operationIds.add(record.id)
      if (typeof record.kind !== 'string' || !(kinds as readonly string[]).includes(record.kind)) {
        fail('FORGE_UNGENERATABLE', `Draft operations[${index}].kind must be one of ${kinds.join(', ')} for template ${template}`)
      }
      if (typeof record.contributionId !== 'string' || !contributionIds.has(record.contributionId)) {
        fail('FORGE_UNGENERATABLE', `Draft operations[${index}].contributionId must name a declared contribution`)
      }
      if (record.input !== 'note' && record.input !== 'selection' && record.input !== 'record') {
        fail('FORGE_UNGENERATABLE', `Draft operations[${index}].input must be note, selection or record`)
      }
      if (record.output !== 'preview' && record.output !== 'insert' && record.output !== 'apply') {
        fail('FORGE_UNGENERATABLE', `Draft operations[${index}].output must be preview, insert or apply`)
      }
      if (record.kind === 'tag' && record.output !== 'apply') {
        fail('FORGE_UNGENERATABLE', `Draft operations[${index}] (tag) output must be apply`)
      }
      if (record.kind === 'translate') {
        if (typeof record.targetLanguage !== 'string' || !(TOOL_TRANSLATE_LANGUAGES as readonly string[]).includes(record.targetLanguage)) {
          fail('FORGE_UNGENERATABLE', `Draft operations[${index}].targetLanguage must be one of ${TOOL_TRANSLATE_LANGUAGES.join(', ')}`)
        }
      } else if (record.targetLanguage !== undefined) {
        fail('FORGE_UNGENERATABLE', `Draft operations[${index}].targetLanguage is only allowed on translate`)
      }
      if (record.kind === 'rewrite') {
        if (record.tone !== undefined && (typeof record.tone !== 'string' || !(TOOL_REWRITE_TONES as readonly string[]).includes(record.tone))) {
          fail('FORGE_UNGENERATABLE', `Draft operations[${index}].tone must be one of ${TOOL_REWRITE_TONES.join(', ')}`)
        }
      } else if (record.tone !== undefined) {
        fail('FORGE_UNGENERATABLE', `Draft operations[${index}].tone is only allowed on rewrite`)
      }
      return {
        id: record.id as string,
        kind: record.kind as string,
        contributionId: record.contributionId as string,
        input: record.input as 'note' | 'selection' | 'record',
        output: record.output as 'preview' | 'insert' | 'apply',
        ...(record.targetLanguage !== undefined ? {targetLanguage: record.targetLanguage as string} : {}),
        ...(record.tone !== undefined ? {tone: record.tone as string} : {}),
      }
    })
  }
  // Tool binding restrictions (design §1.6): the collection owner
  // is the host; reads ride records, writes ride a host function;
  // every binding capability must be a declared permission.
  for (const binding of bindings ?? []) {
    if (!binding.collection.startsWith(`${host.moduleId}.`)) {
      fail('FORGE_UNGENERATABLE', `Tool binding to ${binding.collection} names a collection the host ${host.moduleId} does not own`)
    }
    if (binding.mode === 'read' && binding.via !== 'records') {
      fail('FORGE_UNGENERATABLE', `Tool binding to ${binding.collection} reads via ${binding.via}; tool reads ride records`)
    }
    if (binding.mode === 'write' && binding.via !== 'function') {
      fail('FORGE_UNGENERATABLE', `Tool binding to ${binding.collection} writes via ${binding.via}; tool writes ride a host function`)
    }
    for (const capability of binding.capabilities) {
      const mode = capability === 'records.read' ? 'read' : 'write'
      const requiredPermission = `records:module.${binding.collection}:${mode}`
      if (!permissions.some(p => p.permission === requiredPermission)) {
        fail('FORGE_UNGENERATABLE', `Tool binding to ${binding.collection} requires permission ${requiredPermission}, which the tool does not declare`)
      }
    }
  }
  return out
}

function parsePanelFields(template: string, draft: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (typeof draft.surface !== 'string' || !['composer.media-panel'].includes(draft.surface)) {
    fail('FORGE_UNGENERATABLE', 'Draft surface is required and must be composer.media-panel in v1 (home.glance / module.side-panel are not confirmed against the host surface registry)')
  }
  out.surface = draft.surface
  if (draft.systemImage !== undefined) {
    if (typeof draft.systemImage !== 'string' || draft.systemImage.length > 60 || !SYSTEM_IMAGE.test(draft.systemImage)) {
      fail('FORGE_UNGENERATABLE', 'Draft systemImage must be an SF Symbol name (lowercase letters, digits, dots), at most 60 characters')
    }
    out.systemImage = draft.systemImage
  }
  if (draft.frameHeightPt !== undefined) {
    if (typeof draft.frameHeightPt !== 'number' || !Number.isInteger(draft.frameHeightPt) || draft.frameHeightPt < 200 || draft.frameHeightPt > 600) {
      fail('FORGE_UNGENERATABLE', 'Draft frameHeightPt must be an integer 200..600')
    }
    out.frameHeightPt = draft.frameHeightPt
  }
  const bindings = Array.isArray(draft.bindings) ? (draft.bindings as Array<{mode: string; via: string}>) : []
  if (template === 'scratchpad') {
    if (bindings.length > 0) fail('FORGE_UNGENERATABLE', 'Template scratchpad has no binding (local list only)')
    if (draft.items !== undefined) {
      if (!draft.items || typeof draft.items !== 'object' || Array.isArray(draft.items)) {
        fail('FORGE_UNGENERATABLE', 'Draft items must be an object {fields}')
      }
      const itemsRecord = draft.items as Record<string, unknown>
      for (const key of Object.keys(itemsRecord)) {
        if (key !== 'fields') fail('FORGE_UNGENERATABLE', `Draft items has unknown field: ${key}`)
      }
      if (itemsRecord.fields !== undefined) {
        if (!Array.isArray(itemsRecord.fields) || itemsRecord.fields.length > 12) {
          fail('FORGE_UNGENERATABLE', 'Draft items.fields must be at most 12 fields')
        }
        const fields = (itemsRecord.fields as unknown[]).map((field, index) => parseField(field, `Draft items.fields[${index}]`))
        const seen = new Set<string>()
        for (const field of fields) {
          if (seen.has(field.name)) fail('FORGE_UNGENERATABLE', `Duplicate field in items: ${field.name}`)
          seen.add(field.name)
        }
        out.items = {fields}
      } else {
        out.items = {}
      }
    }
  }
  if (template === 'glance') {
    if (bindings.length < 1 || bindings.some(binding => binding.mode !== 'read' || binding.via !== 'records')) {
      fail('FORGE_UNGENERATABLE', 'Template glance requires at least one binding (mode read, via records)')
    }
    if (!draft.glance || typeof draft.glance !== 'object' || Array.isArray(draft.glance)) {
      fail('FORGE_UNGENERATABLE', 'Draft glance is required for the glance template')
    }
    const glanceRecord = draft.glance as Record<string, unknown>
    for (const key of Object.keys(glanceRecord)) {
      if (!['collection', 'showCount', 'latest', 'titleField'].includes(key)) {
        fail('FORGE_UNGENERATABLE', `Draft glance has unknown field: ${key}`)
      }
    }
    if (typeof glanceRecord.collection !== 'string' || !BINDING_COLLECTION.test(glanceRecord.collection)) {
      fail('FORGE_UNGENERATABLE', 'Draft glance.collection must be <ownerModuleId>.<collectionId>')
    }
    if (!(draft.bindings as Array<{collection: string}>).some(binding => binding.collection === (glanceRecord.collection as string))) {
      fail('FORGE_UNGENERATABLE', 'Draft glance.collection must be one of the collections its bindings read')
    }
    if (glanceRecord.showCount !== undefined && typeof glanceRecord.showCount !== 'boolean') {
      fail('FORGE_UNGENERATABLE', 'Draft glance.showCount must be a boolean')
    }
    if (glanceRecord.latest !== undefined && (typeof glanceRecord.latest !== 'number' || !Number.isInteger(glanceRecord.latest) || glanceRecord.latest < 1 || glanceRecord.latest > 10)) {
      fail('FORGE_UNGENERATABLE', 'Draft glance.latest must be an integer 1..10')
    }
    if (glanceRecord.titleField !== undefined && (typeof glanceRecord.titleField !== 'string' || !LOCAL_ID.test(glanceRecord.titleField))) {
      fail('FORGE_UNGENERATABLE', 'Draft glance.titleField must be a local lowercase identifier')
    }
    out.glance = {
      collection: glanceRecord.collection as string,
      ...(glanceRecord.showCount !== undefined ? {showCount: glanceRecord.showCount as boolean} : {}),
      ...(glanceRecord.latest !== undefined ? {latest: glanceRecord.latest as number} : {}),
      ...(glanceRecord.titleField !== undefined ? {titleField: glanceRecord.titleField as string} : {}),
    }
  }
  if (template === 'composer') {
    if (bindings.length !== 1 || bindings[0]!.mode !== 'write' || bindings[0]!.via !== 'function') {
      fail('FORGE_UNGENERATABLE', 'Template composer requires exactly one binding (mode write, via function)')
    }
    if (!draft.composer || typeof draft.composer !== 'object' || Array.isArray(draft.composer)) {
      fail('FORGE_UNGENERATABLE', 'Draft composer is required for the composer template')
    }
    const composerRecord = draft.composer as Record<string, unknown>
    for (const key of Object.keys(composerRecord)) {
      if (!['collection', 'functionId', 'fields'].includes(key)) {
        fail('FORGE_UNGENERATABLE', `Draft composer has unknown field: ${key}`)
      }
    }
    if (typeof composerRecord.collection !== 'string' || !BINDING_COLLECTION.test(composerRecord.collection)) {
      fail('FORGE_UNGENERATABLE', 'Draft composer.collection must be <ownerModuleId>.<collectionId>')
    }
    if ((composerRecord.collection as string) !== (draft.bindings as Array<{collection: string}>)[0]!.collection) {
      fail('FORGE_UNGENERATABLE', 'Draft composer.collection must be the collection its binding writes')
    }
    if (typeof composerRecord.functionId !== 'string' || !LOCAL_ID.test(composerRecord.functionId)) {
      fail('FORGE_UNGENERATABLE', 'Draft composer.functionId must be a local lowercase identifier')
    }
    if ((composerRecord.functionId as string) !== (draft.bindings as Array<{functionId?: string}>)[0]!.functionId) {
      fail('FORGE_UNGENERATABLE', 'Draft composer.functionId must be the function its binding calls')
    }
    let fields: string[] | undefined
    if (composerRecord.fields !== undefined) {
      if (!Array.isArray(composerRecord.fields) || composerRecord.fields.some(field => typeof field !== 'string' || !LOCAL_ID.test(field))) {
        fail('FORGE_UNGENERATABLE', 'Draft composer.fields must be an array of local lowercase identifiers')
      }
      fields = [...(composerRecord.fields as string[])]
      if (new Set(fields).size !== fields.length) fail('FORGE_UNGENERATABLE', 'Draft composer.fields must not repeat a field')
    }
    out.composer = {
      collection: composerRecord.collection as string,
      functionId: composerRecord.functionId as string,
      ...(fields !== undefined ? {fields} : {}),
    }
  }
  if (template === 'utility') {
    if (bindings.length > 0) fail('FORGE_UNGENERATABLE', 'Template utility has no binding (self-contained tool)')
    if (!draft.utility || typeof draft.utility !== 'object' || Array.isArray(draft.utility)) {
      fail('FORGE_UNGENERATABLE', 'Draft utility is required for the utility template')
    }
    const utilityRecord = draft.utility as Record<string, unknown>
    for (const key of Object.keys(utilityRecord)) {
      if (!['kind', 'spec'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft utility has unknown field: ${key}`)
    }
    if (utilityRecord.kind !== 'calculator' && utilityRecord.kind !== 'timer' && utilityRecord.kind !== 'converter') {
      fail('FORGE_UNGENERATABLE', 'Draft utility.kind must be calculator, timer or converter')
    }
    if (!utilityRecord.spec || typeof utilityRecord.spec !== 'object' || Array.isArray(utilityRecord.spec)) {
      fail('FORGE_UNGENERATABLE', 'Draft utility.spec is required')
    }
    const spec = utilityRecord.spec as Record<string, unknown>
    if (utilityRecord.kind === 'calculator') {
      for (const key of Object.keys(spec)) {
        if (key !== 'operations') fail('FORGE_UNGENERATABLE', `Draft utility.spec has unknown field for calculator: ${key}`)
      }
      if (!Array.isArray(spec.operations) || spec.operations.length < 1 || spec.operations.length > 8) {
        fail('FORGE_UNGENERATABLE', 'Draft utility.spec.operations must be 1..8 operations')
      }
      for (const operation of spec.operations as unknown[]) {
        if (typeof operation !== 'string' || !CALCULATOR_OPERATIONS.has(operation)) {
          fail('FORGE_UNGENERATABLE', `Draft utility.spec.operations has unknown operation: ${String(operation)}`)
        }
      }
      if (new Set(spec.operations as string[]).size !== (spec.operations as string[]).length) {
        fail('FORGE_UNGENERATABLE', 'Draft utility.spec.operations must not repeat an operation')
      }
      out.utility = {kind: 'calculator', spec: {operations: [...(spec.operations as string[])]}}
    } else if (utilityRecord.kind === 'timer') {
      for (const key of Object.keys(spec)) {
        if (!['presetsMinutes', 'stopwatch'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft utility.spec has unknown field for timer: ${key}`)
      }
      if (!Array.isArray(spec.presetsMinutes) || spec.presetsMinutes.length < 1 || spec.presetsMinutes.length > 6) {
        fail('FORGE_UNGENERATABLE', 'Draft utility.spec.presetsMinutes must be 1..6 values')
      }
      for (const preset of spec.presetsMinutes as unknown[]) {
        if (typeof preset !== 'number' || !Number.isInteger(preset) || preset < 1 || preset > 180) {
          fail('FORGE_UNGENERATABLE', 'Draft utility.spec.presetsMinutes values must be integers 1..180')
        }
      }
      if (typeof spec.stopwatch !== 'boolean') fail('FORGE_UNGENERATABLE', 'Draft utility.spec.stopwatch must be a boolean')
      out.utility = {kind: 'timer', spec: {presetsMinutes: [...(spec.presetsMinutes as number[])], stopwatch: spec.stopwatch as boolean}}
    } else {
      for (const key of Object.keys(spec)) {
        if (key !== 'units') fail('FORGE_UNGENERATABLE', `Draft utility.spec has unknown field for converter: ${key}`)
      }
      if (!Array.isArray(spec.units) || spec.units.length < 1 || spec.units.length > 12) {
        fail('FORGE_UNGENERATABLE', 'Draft utility.spec.units must be 1..12 conversions')
      }
      const units = (spec.units as unknown[]).map((entry, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          fail('FORGE_UNGENERATABLE', `Draft utility.spec.units[${index}] must be an object`)
        }
        const record = entry as Record<string, unknown>
        for (const key of Object.keys(record)) {
          if (!['category', 'from', 'to'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft utility.spec.units[${index}] has unknown field: ${key}`)
        }
        if (typeof record.category !== 'string' || !FORGE_CONVERTER_UNITS[record.category]) {
          fail('FORGE_UNGENERATABLE', `Draft utility.spec.units[${index}].category must be one of ${Object.keys(FORGE_CONVERTER_UNITS).join(', ')}`)
        }
        const table = FORGE_CONVERTER_UNITS[record.category as string]!
        if (typeof record.from !== 'string' || !table.includes(record.from) || typeof record.to !== 'string' || !table.includes(record.to)) {
          fail('FORGE_UNGENERATABLE', `Draft utility.spec.units[${index}] from/to must be units of category '${String(record.category)}'`)
        }
        if (record.from === record.to) fail('FORGE_UNGENERATABLE', `Draft utility.spec.units[${index}] from and to must differ`)
        return {category: record.category as string, from: record.from as string, to: record.to as string}
      })
      out.utility = {kind: 'converter', spec: {units}}
    }
  }
  return out
}

function parseGameFields(template: string, draft: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const bindings = Array.isArray(draft.bindings) ? (draft.bindings as Array<{mode: string}>) : []
  for (const binding of bindings) {
    if (binding.mode === 'write') fail('FORGE_UNGENERATABLE', 'A game never writes to another contribution (it may link, never write)')
  }
  if (!draft.game || typeof draft.game !== 'object' || Array.isArray(draft.game)) {
    fail('FORGE_UNGENERATABLE', 'Draft game is required for a game draft')
  }
  const gameRecord = draft.game as Record<string, unknown>
  const spec: Record<string, unknown> = {}
  const requireGrid = (path: string): {w: number; h: number} => {
    const value = gameRecord[path]
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('FORGE_UNGENERATABLE', `Draft game.${path} is required and must be {w, h}`)
    const {w, h} = value as Record<string, unknown>
    if (typeof w !== 'number' || !Number.isInteger(w) || w < 2 || w > 40 || typeof h !== 'number' || !Number.isInteger(h) || h < 2 || h > 40) {
      fail('FORGE_UNGENERATABLE', `Draft game.${path}.w/h must be integers 2..40`)
    }
    return {w: w as number, h: h as number}
  }
  if (template === 'arcade') {
    for (const key of Object.keys(gameRecord)) {
      if (!['grid', 'speedRamp', 'lives', 'collectible', 'hazard', 'seed'].includes(key)) {
        fail('FORGE_UNGENERATABLE', `Draft game has unknown field for arcade: ${key}`)
      }
    }
    spec.grid = requireGrid('grid')
    if (gameRecord.speedRamp !== undefined) {
      const ramp = gameRecord.speedRamp as Record<string, unknown>
      if (!ramp || typeof ramp !== 'object' || Array.isArray(ramp)) fail('FORGE_UNGENERATABLE', 'Draft game.speedRamp must be {start, step, min}')
      for (const key of Object.keys(ramp)) {
        if (!['start', 'step', 'min'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft game.speedRamp has unknown field: ${key}`)
      }
      for (const key of ['start', 'step', 'min']) {
        if (typeof ramp[key] !== 'number' || !Number.isFinite(ramp[key] as number) || (ramp[key] as number) <= 0) {
          fail('FORGE_UNGENERATABLE', `Draft game.speedRamp.${key} must be a positive number`)
        }
      }
      if ((ramp.min as number) >= (ramp.start as number)) fail('FORGE_UNGENERATABLE', 'Draft game.speedRamp.min must be below start')
      spec.speedRamp = {start: ramp.start as number, step: ramp.step as number, min: ramp.min as number}
    } else {
      spec.speedRamp = {start: 170, step: 8, min: 70}
    }
    if (gameRecord.lives !== undefined) {
      if (typeof gameRecord.lives !== 'number' || !Number.isInteger(gameRecord.lives) || gameRecord.lives < 1 || gameRecord.lives > 5) {
        fail('FORGE_UNGENERATABLE', 'Draft game.lives must be an integer 1..5')
      }
      spec.lives = gameRecord.lives
    } else {
      spec.lives = 3
    }
    for (const key of ['collectible', 'hazard'] as const) {
      if (gameRecord[key] !== undefined) {
        if (typeof gameRecord[key] !== 'string' || (gameRecord[key] as string).length < 1 || (gameRecord[key] as string).length > 40 || !LOCAL_ID.test(gameRecord[key] as string)) {
          fail('FORGE_UNGENERATABLE', `Draft game.${key} must be a local lowercase identifier, at most 40 characters`)
        }
        spec[key] = gameRecord[key]
      }
    }
  } else if (template === 'puzzle') {
    for (const key of Object.keys(gameRecord)) {
      if (!['pieces', 'linesToLevel', 'hold', 'seed'].includes(key)) {
        fail('FORGE_UNGENERATABLE', `Draft game has unknown field for puzzle: ${key}`)
      }
    }
    if (!Array.isArray(gameRecord.pieces) || gameRecord.pieces.length < 1 || gameRecord.pieces.length > 7) {
      fail('FORGE_UNGENERATABLE', 'Draft game.pieces must be 1..7 pieces from the fixed tetromino set')
    }
    for (const piece of gameRecord.pieces as unknown[]) {
      if (typeof piece !== 'string' || !FORGE_PUZZLE_PIECES.includes(piece as never)) {
        fail('FORGE_UNGENERATABLE', `Draft game.pieces has unknown piece: ${String(piece)} (fixed set: ${FORGE_PUZZLE_PIECES.join(', ')})`)
      }
    }
    if (new Set(gameRecord.pieces as string[]).size !== (gameRecord.pieces as string[]).length) {
      fail('FORGE_UNGENERATABLE', 'Draft game.pieces must not repeat a piece')
    }
    spec.pieces = [...(gameRecord.pieces as string[])]
    if (gameRecord.linesToLevel !== undefined) {
      if (typeof gameRecord.linesToLevel !== 'number' || !Number.isInteger(gameRecord.linesToLevel) || gameRecord.linesToLevel < 1 || gameRecord.linesToLevel > 100) {
        fail('FORGE_UNGENERATABLE', 'Draft game.linesToLevel must be an integer 1..100')
      }
      spec.linesToLevel = gameRecord.linesToLevel
    } else {
      spec.linesToLevel = 10
    }
    spec.hold = gameRecord.hold === true
  } else if (template === 'board') {
    for (const key of Object.keys(gameRecord)) {
      if (!['board', 'pieces', 'winCondition', 'seed'].includes(key)) {
        fail('FORGE_UNGENERATABLE', `Draft game has unknown field for board: ${key}`)
      }
    }
    spec.board = requireGrid('board')
    if (!Array.isArray(gameRecord.pieces) || gameRecord.pieces.length < 1 || gameRecord.pieces.length > 8) {
      fail('FORGE_UNGENERATABLE', 'Draft game.pieces must be 1..8 pieces from the fixed set')
    }
    for (const piece of gameRecord.pieces as unknown[]) {
      if (typeof piece !== 'string' || !['pawn', 'rook', 'knight', 'bishop', 'queen', 'king', 'checker', 'token'].includes(piece)) {
        fail('FORGE_UNGENERATABLE', `Draft game.pieces has unknown piece: ${String(piece)}`)
      }
    }
    spec.pieces = [...(gameRecord.pieces as string[])]
    if (gameRecord.winCondition !== 'capture' && gameRecord.winCondition !== 'connect' && gameRecord.winCondition !== 'checkmate' && gameRecord.winCondition !== 'points') {
      fail('FORGE_UNGENERATABLE', 'Draft game.winCondition must be capture, connect, checkmate or points')
    }
    spec.winCondition = gameRecord.winCondition
  } else if (template === 'runner') {
    for (const key of Object.keys(gameRecord)) {
      if (!['speedCurve', 'obstacles', 'powerups', 'seed'].includes(key)) {
        fail('FORGE_UNGENERATABLE', `Draft game has unknown field for runner: ${key}`)
      }
    }
    if (gameRecord.speedCurve !== undefined) {
      const curve = gameRecord.speedCurve as Record<string, unknown>
      if (!curve || typeof curve !== 'object' || Array.isArray(curve)) fail('FORGE_UNGENERATABLE', 'Draft game.speedCurve must be {start, max, ramp}')
      for (const key of ['start', 'max', 'ramp']) {
        if (typeof curve[key] !== 'number' || !Number.isFinite(curve[key] as number) || (curve[key] as number) <= 0) {
          fail('FORGE_UNGENERATABLE', `Draft game.speedCurve.${key} must be a positive number`)
        }
      }
      if ((curve.max as number) <= (curve.start as number)) fail('FORGE_UNGENERATABLE', 'Draft game.speedCurve.max must be above start')
      spec.speedCurve = {start: curve.start as number, max: curve.max as number, ramp: curve.ramp as number}
    } else {
      spec.speedCurve = {start: 200, max: 600, ramp: 5}
    }
    if (!Array.isArray(gameRecord.obstacles) || gameRecord.obstacles.length < 1 || gameRecord.obstacles.length > 5) {
      fail('FORGE_UNGENERATABLE', 'Draft game.obstacles must be 1..5 obstacles from the fixed set')
    }
    for (const obstacle of gameRecord.obstacles as unknown[]) {
      if (typeof obstacle !== 'string' || !FORGE_RUNNER_OBSTACLES.includes(obstacle as never)) {
        fail('FORGE_UNGENERATABLE', `Draft game.obstacles has unknown obstacle: ${String(obstacle)} (fixed set: ${FORGE_RUNNER_OBSTACLES.join(', ')})`)
      }
    }
    spec.obstacles = [...(gameRecord.obstacles as string[])]
    if (gameRecord.powerups !== undefined) {
      if (!Array.isArray(gameRecord.powerups) || gameRecord.powerups.length > 4) {
        fail('FORGE_UNGENERATABLE', 'Draft game.powerups must be at most 4 powerups from the fixed set')
      }
      for (const powerup of gameRecord.powerups as unknown[]) {
        if (typeof powerup !== 'string' || !FORGE_RUNNER_POWERUPS.includes(powerup as never)) {
          fail('FORGE_UNGENERATABLE', `Draft game.powerups has unknown powerup: ${String(powerup)} (fixed set: ${FORGE_RUNNER_POWERUPS.join(', ')})`)
        }
      }
      spec.powerups = [...(gameRecord.powerups as string[])]
    }
  } else {
    // voxel
    for (const key of Object.keys(gameRecord)) {
      if (!['worldSeed', 'worldSize', 'blocks', 'seed'].includes(key)) {
        fail('FORGE_UNGENERATABLE', `Draft game has unknown field for voxel: ${key}`)
      }
    }
    if (typeof gameRecord.worldSeed !== 'number' || !Number.isInteger(gameRecord.worldSeed)) {
      fail('FORGE_UNGENERATABLE', 'Draft game.worldSeed must be an integer')
    }
    spec.worldSeed = gameRecord.worldSeed
    if (!gameRecord.worldSize || typeof gameRecord.worldSize !== 'object' || Array.isArray(gameRecord.worldSize)) {
      fail('FORGE_UNGENERATABLE', 'Draft game.worldSize is required and must be {x, y, z}')
    }
    const size = gameRecord.worldSize as Record<string, unknown>
    for (const axis of ['x', 'y', 'z']) {
      if (typeof size[axis] !== 'number' || !Number.isInteger(size[axis]) || (size[axis] as number) < 8 || (size[axis] as number) > 64) {
        fail('FORGE_UNGENERATABLE', `Draft game.worldSize.${axis} must be an integer 8..64`)
      }
    }
    spec.worldSize = {x: size.x as number, y: size.y as number, z: size.z as number}
    if (!Array.isArray(gameRecord.blocks) || gameRecord.blocks.length < 1 || gameRecord.blocks.length > 16) {
      fail('FORGE_UNGENERATABLE', 'Draft game.blocks must be 1..16 blocks from the fixed palette')
    }
    for (const block of gameRecord.blocks as unknown[]) {
      if (typeof block !== 'string' || !FORGE_VOXEL_BLOCKS.includes(block as never)) {
        fail('FORGE_UNGENERATABLE', `Draft game.blocks has unknown block: ${String(block)} (fixed palette: ${FORGE_VOXEL_BLOCKS.join(', ')})`)
      }
    }
    if (new Set(gameRecord.blocks as string[]).size !== (gameRecord.blocks as string[]).length) {
      fail('FORGE_UNGENERATABLE', 'Draft game.blocks must not repeat a block')
    }
    spec.blocks = [...(gameRecord.blocks as string[])]
  }
  if (gameRecord.seed !== undefined) {
    if (typeof gameRecord.seed !== 'number' || !Number.isInteger(gameRecord.seed)) {
      fail('FORGE_UNGENERATABLE', 'Draft game.seed must be an integer')
    }
    spec.seed = gameRecord.seed
  } else {
    spec.seed = 1
  }
  out.game = spec as ForgeDraftGameSpec
  if (draft.orientation !== undefined) {
    if (draft.orientation !== 'portrait' && draft.orientation !== 'landscape') {
      fail('FORGE_UNGENERATABLE', 'Draft orientation must be portrait or landscape')
    }
    out.orientation = draft.orientation
  }
  if (draft.touchControls !== undefined) {
    if (typeof draft.touchControls !== 'string' || !['swipe', 'buttons', 'joystick+tap'].includes(draft.touchControls)) {
      fail('FORGE_UNGENERATABLE', 'Draft touchControls must be swipe, buttons or joystick+tap')
    }
    out.touchControls = draft.touchControls
  }
  if (draft.graphics !== undefined) {
    if (draft.graphics !== '2d' && draft.graphics !== '3d') {
      fail('FORGE_UNGENERATABLE', 'Draft graphics must be 2d or 3d')
    }
    const expected = template === 'voxel' ? '3d' : '2d'
    if (draft.graphics !== expected) {
      fail('FORGE_UNGENERATABLE', `Draft graphics must be ${expected} for the ${template} template (engine match)`)
    }
    out.graphics = draft.graphics
  }
  if (draft.scoring !== undefined) {
    if (!draft.scoring || typeof draft.scoring !== 'object' || Array.isArray(draft.scoring)) {
      fail('FORGE_UNGENERATABLE', 'Draft scoring must be an object {best, achievements}')
    }
    const scoringRecord = draft.scoring as Record<string, unknown>
    for (const key of Object.keys(scoringRecord)) {
      if (!['best', 'achievements'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft scoring has unknown field: ${key}`)
    }
    if (scoringRecord.best !== undefined && typeof scoringRecord.best !== 'boolean') {
      fail('FORGE_UNGENERATABLE', 'Draft scoring.best must be a boolean')
    }
    let achievements: string[] | undefined
    if (scoringRecord.achievements !== undefined) {
      if (!Array.isArray(scoringRecord.achievements) || scoringRecord.achievements.length > 10) {
        fail('FORGE_UNGENERATABLE', 'Draft scoring.achievements must be at most 10 achievement ids')
      }
      achievements = (scoringRecord.achievements as unknown[]).map(entry => {
        if (typeof entry !== 'string' || !LOCAL_ID.test(entry)) {
          fail('FORGE_UNGENERATABLE', 'Draft scoring.achievements entries must be local lowercase identifiers (declared Bridge v1 ids)')
        }
        return entry as string
      })
      if (new Set(achievements).size !== achievements.length) fail('FORGE_UNGENERATABLE', 'Draft scoring.achievements must not repeat an id')
    }
    out.scoring = {
      ...(scoringRecord.best !== undefined ? {best: scoringRecord.best as boolean} : {}),
      ...(achievements !== undefined ? {achievements} : {}),
    }
  }
  return out
}

function parsePluginFields(template: string, draft: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!draft.target || typeof draft.target !== 'object' || Array.isArray(draft.target)) {
    fail('FORGE_UNGENERATABLE', 'Draft target is required for a plugin draft')
  }
  const targetRecord = draft.target as Record<string, unknown>
  for (const key of Object.keys(targetRecord)) {
    if (!['moduleId', 'versionRange', 'collection'].includes(key)) {
      fail('FORGE_UNGENERATABLE', `Draft target has unknown field: ${key}`)
    }
  }
  if (typeof targetRecord.moduleId !== 'string' || !MODULE_ID.test(targetRecord.moduleId)) {
    fail('FORGE_UNGENERATABLE', 'Draft target.moduleId must be a lowercase reverse-domain identifier')
  }
  if (typeof targetRecord.versionRange !== 'string' || !VERSION_RANGE.test(targetRecord.versionRange) || !/[0-9]/.test(targetRecord.versionRange)) {
    fail('FORGE_UNGENERATABLE', 'Draft target.versionRange must be a semver range (e.g. ^1.0.0)')
  }
  if (typeof targetRecord.collection !== 'string' || !LOCAL_ID.test(targetRecord.collection)) {
    fail('FORGE_UNGENERATABLE', 'Draft target.collection must be a local lowercase identifier')
  }
  const target: ForgeDraftPluginTarget = {
    moduleId: targetRecord.moduleId as string,
    versionRange: targetRecord.versionRange as string,
    collection: targetRecord.collection as string,
  }
  out.target = target
  const templateMeta = PLUGIN_TEMPLATE_ACTIONS[template]!

  // Hooks: exactly one of functionId/actionId each. The auto-tag hard
  // rules, enforced here: a mutating write rides only an ACTION binding
  // (the template's action id); a function binding may only name one of
  // the template's side-effect-free functions — naming the action id as
  // a function is the B3 negative case and fails here. An ACTION binding
  // and a function binding must not share a hook.
  if (template === 'digest') {
    if (draft.hooks !== undefined && (!Array.isArray(draft.hooks) || draft.hooks.length > 0)) {
      fail('FORGE_UNGENERATABLE', 'Template digest is job-triggered, not hook-triggered; it declares no hooks')
    }
  } else {
    if (!Array.isArray(draft.hooks) || draft.hooks.length < 1 || draft.hooks.length > 8) {
      fail('FORGE_UNGENERATABLE', 'Draft hooks must be 1..8 hook bindings for this plugin template')
    }
    const hooks = (draft.hooks as unknown[]).map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft hooks[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!['hook', 'functionId', 'actionId', 'requiredCapability'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft hooks[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.hook !== 'string' || !(FORGE_PLUGIN_HOOKS as readonly string[]).includes(record.hook)) {
        fail('FORGE_UNGENERATABLE', `Draft hooks[${index}].hook must be one of ${FORGE_PLUGIN_HOOKS.join(', ')}`)
      }
      const hasFunction = record.functionId !== undefined
      const hasAction = record.actionId !== undefined
      if (hasFunction === hasAction) {
        fail('FORGE_UNGENERATABLE', `Draft hooks[${index}] must declare exactly one of functionId / actionId`)
      }
      if (hasFunction) {
        if (typeof record.functionId !== 'string' || !templateMeta.functions.includes(record.functionId)) {
          fail('FORGE_UNGENERATABLE', `Draft hooks[${index}].functionId '${String(record.functionId)}' is not a side-effect-free function of the ${template} template (${templateMeta.functions.join(', ')}) — a mutating write must ride the ACTION binding, never a function binding`)
        }
      }
      if (hasAction) {
        if (typeof record.actionId !== 'string' || record.actionId !== templateMeta.actionId) {
          fail('FORGE_UNGENERATABLE', `Draft hooks[${index}].actionId must be '${templateMeta.actionId ?? '(none)'}' for the ${template} template`)
        }
      }
      if (record.requiredCapability !== undefined && record.requiredCapability !== 'records.read' && record.requiredCapability !== 'records.write') {
        fail('FORGE_UNGENERATABLE', `Draft hooks[${index}].requiredCapability must be records.read or records.write in v1`)
      }
      return {
        hook: record.hook as string,
        ...(hasFunction ? {functionId: record.functionId as string} : {}),
        ...(hasAction ? {actionId: record.actionId as string} : {}),
        ...(record.requiredCapability !== undefined ? {requiredCapability: record.requiredCapability as string} : {}),
      }
    })
    const hooksByName = new Map<string, Array<'function' | 'action'>>()
    for (const hook of hooks) {
      const kinds = hooksByName.get(hook.hook) ?? []
      kinds.push(hook.functionId !== undefined ? 'function' : 'action')
      hooksByName.set(hook.hook, kinds)
    }
    for (const [hookName, kinds] of hooksByName) {
      if (kinds.includes('function') && kinds.includes('action')) {
        fail('FORGE_UNGENERATABLE', `Hook ${hookName} must not carry both a function binding and an ACTION binding`)
      }
      if (kinds.filter(kind => kind === 'action').length > 1) {
        fail('FORGE_UNGENERATABLE', `Hook ${hookName} must not carry two ACTION bindings`)
      }
    }
    out.hooks = hooks
  }
  // Family bindings must agree with the target and the template: a
  // binding's collection is the target collection, an action binding
  // names the template action, a function binding names an emitted
  // side-effect-free function.
  if (Array.isArray(draft.bindings)) {
    for (const binding of draft.bindings as Array<{collection: string; actionId?: string; functionId?: string}>) {
      if (binding.collection !== `${target.moduleId}.${target.collection}`) {
        fail('FORGE_UNGENERATABLE', `A plugin binding must point at its target collection (${target.moduleId}.${target.collection})`)
      }
      if (binding.actionId !== undefined && binding.actionId !== templateMeta.actionId) {
        fail('FORGE_UNGENERATABLE', `A plugin binding actionId must be '${templateMeta.actionId ?? '(none)'}' for the ${template} template`)
      }
      if (binding.functionId !== undefined && !templateMeta.functions.includes(binding.functionId)) {
        fail('FORGE_UNGENERATABLE', `A plugin binding functionId '${binding.functionId}' is not a side-effect-free function of the ${template} template`)
      }
    }
  }

  if (template === 'auto-tag') {
    if (!Array.isArray(draft.rules) || draft.rules.length < 1 || draft.rules.length > 50) {
      fail('FORGE_UNGENERATABLE', 'Draft rules must be 1..50 rules for the auto-tag template')
    }
    const rules = (draft.rules as unknown[]).map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (!['id', 'match', 'tag', 'stopOnMatch'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft rules[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.id !== 'string' || !LOCAL_ID.test(record.id)) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].id must be a local lowercase identifier`)
      }
      if (!record.match || typeof record.match !== 'object' || Array.isArray(record.match)) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].match must be an object {field, pattern, kind}`)
      }
      const match = record.match as Record<string, unknown>
      for (const key of Object.keys(match)) {
        if (!['field', 'pattern', 'kind'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft rules[${index}].match has unknown field: ${key}`)
      }
      if (typeof match.field !== 'string' || !LOCAL_ID.test(match.field)) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].match.field must be a local lowercase identifier`)
      }
      if (typeof match.pattern !== 'string' || match.pattern.length < 1 || match.pattern.length > 200) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].match.pattern must be 1..200 characters`)
      }
      if (match.kind !== 'keyword' && match.kind !== 'regex' && match.kind !== 'equals') {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].match.kind must be keyword, regex or equals`)
      }
      if (match.kind === 'regex') {
        // ReDoS-safe guard (v1): length cap + must compile + no
        // backreferences (the catastrophic-pattern class).
        if (/\\[1-9]/.test(match.pattern)) {
          fail('FORGE_UNGENERATABLE', `Draft rules[${index}].match.pattern must not contain backreferences`)
        }
        try {
          new RegExp(match.pattern, 'iu')
        } catch {
          fail('FORGE_UNGENERATABLE', `Draft rules[${index}].match.pattern is not a valid regular expression`)
        }
      }
      if (typeof record.tag !== 'string' || record.tag.length < 1 || record.tag.length > 80) {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].tag must be 1..80 characters`)
      }
      if (record.stopOnMatch !== undefined && typeof record.stopOnMatch !== 'boolean') {
        fail('FORGE_UNGENERATABLE', `Draft rules[${index}].stopOnMatch must be a boolean`)
      }
      return {
        id: record.id as string,
        match: {field: match.field as string, pattern: match.pattern as string, kind: match.kind as 'keyword' | 'regex' | 'equals'},
        tag: record.tag as string,
        ...(record.stopOnMatch !== undefined ? {stopOnMatch: record.stopOnMatch as boolean} : {}),
      }
    })
    const seen = new Set<string>()
    for (const rule of rules) {
      if (seen.has(rule.id)) fail('FORGE_UNGENERATABLE', `Duplicate rule id: ${rule.id}`)
      seen.add(rule.id)
    }
    out.rules = rules
  }
  if (template === 'audit-trail' && draft.audited !== undefined) {
    if (!draft.audited || typeof draft.audited !== 'object' || Array.isArray(draft.audited)) {
      fail('FORGE_UNGENERATABLE', 'Draft audited must be an object {collections, events}')
    }
    const auditedRecord = draft.audited as Record<string, unknown>
    for (const key of Object.keys(auditedRecord)) {
      if (!['collections', 'events'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft audited has unknown field: ${key}`)
    }
    if (!Array.isArray(auditedRecord.collections) || auditedRecord.collections.length < 1) {
      fail('FORGE_UNGENERATABLE', 'Draft audited.collections must be a non-empty array')
    }
    for (const collection of auditedRecord.collections as unknown[]) {
      if (typeof collection !== 'string' || !LOCAL_ID.test(collection)) {
        fail('FORGE_UNGENERATABLE', 'Draft audited.collections entries must be local lowercase identifiers')
      }
    }
    if (!Array.isArray(auditedRecord.events) || auditedRecord.events.length < 1) {
      fail('FORGE_UNGENERATABLE', 'Draft audited.events must be a non-empty array')
    }
    for (const event of auditedRecord.events as unknown[]) {
      if (event !== 'create' && event !== 'update' && event !== 'delete') {
        fail('FORGE_UNGENERATABLE', `Draft audited.events has unknown event: ${String(event)}`)
      }
    }
    out.audited = {
      collections: [...(auditedRecord.collections as string[])],
      events: [...(auditedRecord.events as Array<'create' | 'update' | 'delete'>)],
    }
  }
  if (template === 'duplicate-guard') {
    if (!Array.isArray(draft.keyFields) || draft.keyFields.length < 1 || draft.keyFields.length > 3) {
      fail('FORGE_UNGENERATABLE', 'Draft keyFields must be 1..3 fields for the duplicate-guard template')
    }
    for (const field of draft.keyFields as unknown[]) {
      if (typeof field !== 'string' || !LOCAL_ID.test(field)) {
        fail('FORGE_UNGENERATABLE', 'Draft keyFields entries must be local lowercase identifiers')
      }
    }
    if (new Set(draft.keyFields as string[]).size !== (draft.keyFields as string[]).length) {
      fail('FORGE_UNGENERATABLE', 'Draft keyFields must not repeat a field')
    }
    out.keyFields = [...(draft.keyFields as string[])]
    if (draft.onDuplicate !== 'block' && draft.onDuplicate !== 'flag') {
      fail('FORGE_UNGENERATABLE', 'Draft onDuplicate must be block or flag for the duplicate-guard template')
    }
    out.onDuplicate = draft.onDuplicate
  }
  if (template === 'digest') {
    if (!draft.digest || typeof draft.digest !== 'object' || Array.isArray(draft.digest)) {
      fail('FORGE_UNGENERATABLE', 'Draft digest is required for the digest template')
    }
    const digestRecord = draft.digest as Record<string, unknown>
    for (const key of Object.keys(digestRecord)) {
      if (!['collections', 'window', 'includeCounts'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft digest has unknown field: ${key}`)
    }
    if (!Array.isArray(digestRecord.collections) || digestRecord.collections.length < 1) {
      fail('FORGE_UNGENERATABLE', 'Draft digest.collections must be a non-empty array')
    }
    for (const collection of digestRecord.collections as unknown[]) {
      if (typeof collection !== 'string' || !LOCAL_ID.test(collection)) {
        fail('FORGE_UNGENERATABLE', 'Draft digest.collections entries must be local lowercase identifiers')
      }
    }
    if (digestRecord.window !== 'daily' && digestRecord.window !== 'weekly') {
      fail('FORGE_UNGENERATABLE', 'Draft digest.window must be daily or weekly')
    }
    if (typeof digestRecord.includeCounts !== 'boolean') {
      fail('FORGE_UNGENERATABLE', 'Draft digest.includeCounts must be a boolean')
    }
    out.digest = {
      collections: [...(digestRecord.collections as string[])],
      window: digestRecord.window as 'daily' | 'weekly',
      includeCounts: digestRecord.includeCounts as boolean,
    }
  }
  if (template === 'archive') {
    if (!draft.archive || typeof draft.archive !== 'object' || Array.isArray(draft.archive)) {
      fail('FORGE_UNGENERATABLE', 'Draft archive is required for the archive template')
    }
    const archiveRecord = draft.archive as Record<string, unknown>
    for (const key of Object.keys(archiveRecord)) {
      if (!['collection', 'rule', 'archiveCollection'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft archive has unknown field: ${key}`)
    }
    if (typeof archiveRecord.collection !== 'string' || !LOCAL_ID.test(archiveRecord.collection)) {
      fail('FORGE_UNGENERATABLE', 'Draft archive.collection must be a local lowercase identifier')
    }
    if (typeof archiveRecord.archiveCollection !== 'string' || !LOCAL_ID.test(archiveRecord.archiveCollection)) {
      fail('FORGE_UNGENERATABLE', 'Draft archive.archiveCollection must be a local lowercase identifier')
    }
    if (archiveRecord.collection === archiveRecord.archiveCollection) {
      fail('FORGE_UNGENERATABLE', 'Draft archive.archiveCollection must differ from archive.collection')
    }
    if (!archiveRecord.rule || typeof archiveRecord.rule !== 'object' || Array.isArray(archiveRecord.rule)) {
      fail('FORGE_UNGENERATABLE', 'Draft archive.rule must be an object {field, olderThanDays?, equals?}')
    }
    const rule = archiveRecord.rule as Record<string, unknown>
    for (const key of Object.keys(rule)) {
      if (!['field', 'olderThanDays', 'equals'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft archive.rule has unknown field: ${key}`)
    }
    if (typeof rule.field !== 'string' || !LOCAL_ID.test(rule.field)) {
      fail('FORGE_UNGENERATABLE', 'Draft archive.rule.field must be a local lowercase identifier')
    }
    if (rule.olderThanDays !== undefined && (typeof rule.olderThanDays !== 'number' || !Number.isInteger(rule.olderThanDays) || rule.olderThanDays < 1 || rule.olderThanDays > 3650)) {
      fail('FORGE_UNGENERATABLE', 'Draft archive.rule.olderThanDays must be an integer 1..3650')
    }
    if (rule.equals !== undefined && typeof rule.equals !== 'string') {
      fail('FORGE_UNGENERATABLE', 'Draft archive.rule.equals must be a string')
    }
    if (rule.olderThanDays === undefined && rule.equals === undefined) {
      fail('FORGE_UNGENERATABLE', 'Draft archive.rule needs olderThanDays or equals')
    }
    out.archive = {
      collection: archiveRecord.collection as string,
      rule: {
        field: rule.field as string,
        ...(rule.olderThanDays !== undefined ? {olderThanDays: rule.olderThanDays as number} : {}),
        ...(rule.equals !== undefined ? {equals: rule.equals as string} : {}),
      },
      archiveCollection: archiveRecord.archiveCollection as string,
    }
  }
  return out
}

function parseExtensionFields(template: string, draft: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  // The browser-declaration fields follow the same rules the live
  // registry validator enforces (single implementation in browser.ts).
  if (!Array.isArray(draft.matches) || draft.matches.length < 1 || draft.matches.length > 20) {
    fail('FORGE_UNGENERATABLE', 'Draft matches must be 1..20 match patterns for a standalone extension')
  }
  // Host-pattern rule, verbatim from packages/greenfield-module-manifest/
  // src/browser.ts (BROWSER_MATCH_PATTERN, unexported there): `*`, a
  // bare host, or `*.host` — lowercase, no scheme, path or port.
  const HOST_MATCH_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/
  const normalizedMatches = (draft.matches as unknown[]).map((entry, index) => {
    if (typeof entry !== 'string' || entry.length < 1 || entry.length > 253) {
      fail('FORGE_UNGENERATABLE', `Draft matches[${index}] must be 1..253 characters`)
    }
    if (entry !== entry.toLowerCase()) {
      fail('FORGE_UNGENERATABLE', `Draft matches[${index}] must be lowercase`)
    }
    if (entry.includes('://')) {
      if (!/^(https?|\*):\/\/(\*|(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)\/.*$/.test(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft matches[${index}] must be an MV3 URL match pattern (e.g. https://*/*)`)
      }
      return entry
    }
    if (entry.includes('/') || entry.includes(':')) {
      fail('FORGE_UNGENERATABLE', `Draft matches[${index}] must be a host pattern or an MV3 URL match pattern`)
    }
    if (entry !== '*' && !HOST_MATCH_PATTERN.test(entry)) {
      fail('FORGE_UNGENERATABLE', `Draft matches[${index}] must be '*', a bare host, or '*.host'`)
    }
    return mv3MatchPattern(entry)
  })
  const browserIssues: Array<{path: string; code: string; message: string}> = []
  validateBrowserExtensionDeclaration(
    {matches: ['*'], blockRules: draft.blockRules, css: draft.css, pageActions: draft.pageActions, reader: draft.reader},
    'extension',
    (path, code, message) => browserIssues.push({path, code, message}),
  )
  if (browserIssues.length > 0) {
    const first = browserIssues[0]!
    fail('FORGE_UNGENERATABLE', `Draft extension ${first.code} at ${first.path}: ${first.message}`)
  }
  out.matches = normalizedMatches
  if (draft.blockRules !== undefined) out.blockRules = draft.blockRules as unknown[]
  if (draft.css !== undefined) out.css = draft.css as string
  if (draft.pageActions !== undefined) out.pageActions = draft.pageActions as ForgeDraftPageAction[]
  if (draft.reader !== undefined) out.reader = draft.reader as ForgeDraftReaderTweaks
  if (draft.popup !== undefined) {
    if (!draft.popup || typeof draft.popup !== 'object' || Array.isArray(draft.popup)) {
      fail('FORGE_UNGENERATABLE', 'Draft popup must be an object {blocks}')
    }
    const popupRecord = draft.popup as Record<string, unknown>
    for (const key of Object.keys(popupRecord)) {
      if (key !== 'blocks') fail('FORGE_UNGENERATABLE', `Draft popup has unknown field: ${key}`)
    }
    out.popup = {blocks: parseBlocks(popupRecord.blocks, POPUP_BLOCK_KINDS, 'Draft popup.blocks', 12)}
  }
  if (draft.storageKey !== undefined) {
    if (typeof draft.storageKey !== 'string' || draft.storageKey.length < 1 || draft.storageKey.length > 120) {
      fail('FORGE_UNGENERATABLE', 'Draft storageKey must be 1..120 characters')
    }
    out.storageKey = draft.storageKey
  }
  if (template === 'notes' || template === 'password') {
    if (draft.popup === undefined) {
      fail('FORGE_UNGENERATABLE', `Draft popup is required for the ${template} template`)
    }
  }
  if (template === 'password') {
    if (!draft.password || typeof draft.password !== 'object' || Array.isArray(draft.password)) {
      fail('FORGE_UNGENERATABLE', 'Draft password is required for the password template')
    }
    const passwordRecord = draft.password as Record<string, unknown>
    for (const key of Object.keys(passwordRecord)) {
      if (!['minLength', 'maxLength', 'charsets'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft password has unknown field: ${key}`)
    }
    if (typeof passwordRecord.minLength !== 'number' || !Number.isInteger(passwordRecord.minLength) || passwordRecord.minLength < 4 || passwordRecord.minLength > 128) {
      fail('FORGE_UNGENERATABLE', 'Draft password.minLength must be an integer 4..128')
    }
    if (typeof passwordRecord.maxLength !== 'number' || !Number.isInteger(passwordRecord.maxLength) || passwordRecord.maxLength < 4 || passwordRecord.maxLength > 128) {
      fail('FORGE_UNGENERATABLE', 'Draft password.maxLength must be an integer 4..128')
    }
    if ((passwordRecord.maxLength as number) < (passwordRecord.minLength as number)) {
      fail('FORGE_UNGENERATABLE', 'Draft password.maxLength must be at least minLength')
    }
    if (!Array.isArray(passwordRecord.charsets) || passwordRecord.charsets.length < 1 || passwordRecord.charsets.length > 4) {
      fail('FORGE_UNGENERATABLE', 'Draft password.charsets must be 1..4 charsets')
    }
    for (const charset of passwordRecord.charsets as unknown[]) {
      if (charset !== 'lower' && charset !== 'upper' && charset !== 'digits' && charset !== 'symbols') {
        fail('FORGE_UNGENERATABLE', `Draft password.charsets has unknown charset: ${String(charset)}`)
      }
    }
    out.password = {
      minLength: passwordRecord.minLength as number,
      maxLength: passwordRecord.maxLength as number,
      charsets: [...(passwordRecord.charsets as Array<'lower' | 'upper' | 'digits' | 'symbols'>)],
    }
  }
  if (template === 'reader') {
    if (!draft.readerSpec || typeof draft.readerSpec !== 'object' || Array.isArray(draft.readerSpec)) {
      fail('FORGE_UNGENERATABLE', 'Draft readerSpec is required for the reader template')
    }
    const readerRecord = draft.readerSpec as Record<string, unknown>
    for (const key of Object.keys(readerRecord)) {
      if (!['fontSizes', 'themes'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft readerSpec has unknown field: ${key}`)
    }
    if (!Array.isArray(readerRecord.fontSizes) || readerRecord.fontSizes.length < 1 || readerRecord.fontSizes.length > 8) {
      fail('FORGE_UNGENERATABLE', 'Draft readerSpec.fontSizes must be 1..8 sizes')
    }
    for (const size of readerRecord.fontSizes as unknown[]) {
      if (typeof size !== 'number' || !Number.isFinite(size) || size < 8 || size > 48) {
        fail('FORGE_UNGENERATABLE', 'Draft readerSpec.fontSizes values must be numbers 8..48')
      }
    }
    if (!Array.isArray(readerRecord.themes) || readerRecord.themes.length < 1) {
      fail('FORGE_UNGENERATABLE', 'Draft readerSpec.themes must be a non-empty array')
    }
    for (const theme of readerRecord.themes as unknown[]) {
      if (theme !== 'light' && theme !== 'dark' && theme !== 'sepia') {
        fail('FORGE_UNGENERATABLE', `Draft readerSpec.themes has unknown theme: ${String(theme)}`)
      }
    }
    out.readerSpec = {
      fontSizes: [...(readerRecord.fontSizes as number[])],
      themes: [...(readerRecord.themes as Array<'light' | 'dark' | 'sepia'>)],
    }
  }
  if (template === 'cleaner') {
    if (!draft.cleaner || typeof draft.cleaner !== 'object' || Array.isArray(draft.cleaner)) {
      fail('FORGE_UNGENERATABLE', 'Draft cleaner is required for the cleaner template')
    }
    const cleanerRecord = draft.cleaner as Record<string, unknown>
    for (const key of Object.keys(cleanerRecord)) {
      if (!['params', 'keepParams'].includes(key)) fail('FORGE_UNGENERATABLE', `Draft cleaner has unknown field: ${key}`)
    }
    if (!Array.isArray(cleanerRecord.params) || cleanerRecord.params.length < 1 || cleanerRecord.params.length > 40) {
      fail('FORGE_UNGENERATABLE', 'Draft cleaner.params must be 1..40 parameter names')
    }
    for (const param of cleanerRecord.params as unknown[]) {
      if (typeof param !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(param)) {
        fail('FORGE_UNGENERATABLE', `Draft cleaner.params entries must match ^[a-zA-Z0-9_-]+$: ${String(param)}`)
      }
    }
    let keepParams: string[] | undefined
    if (cleanerRecord.keepParams !== undefined) {
      if (!Array.isArray(cleanerRecord.keepParams)) fail('FORGE_UNGENERATABLE', 'Draft cleaner.keepParams must be an array')
      for (const param of cleanerRecord.keepParams as unknown[]) {
        if (typeof param !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(param)) {
          fail('FORGE_UNGENERATABLE', `Draft cleaner.keepParams entries must match ^[a-zA-Z0-9_-]+$: ${String(param)}`)
        }
      }
      keepParams = [...(cleanerRecord.keepParams as string[])]
    }
    out.cleaner = {
      params: [...(cleanerRecord.params as string[])],
      ...(keepParams !== undefined ? {keepParams} : {}),
    }
  }
  if (template === 'dark-mode') {
    if (!draft.darkMode || typeof draft.darkMode !== 'object' || Array.isArray(draft.darkMode)) {
      fail('FORGE_UNGENERATABLE', 'Draft darkMode is required for the dark-mode template')
    }
    const darkRecord = draft.darkMode as Record<string, unknown>
    for (const key of Object.keys(darkRecord)) {
      if (key !== 'css') fail('FORGE_UNGENERATABLE', `Draft darkMode has unknown field: ${key}`)
    }
    if (typeof darkRecord.css !== 'string' || darkRecord.css.length < 1 || darkRecord.css.length > 20 * 1024) {
      fail('FORGE_UNGENERATABLE', 'Draft darkMode.css must be 1..20 KiB')
    }
    if (/@import/i.test(darkRecord.css) || /url\s*\(/i.test(darkRecord.css)) {
      fail('FORGE_UNGENERATABLE', 'Draft darkMode.css must not contain @import or url() (no remote fetches)')
    }
    out.darkMode = {css: darkRecord.css as string}
  }
  return out
}

/** Slot of a declared opening asset: the collectOpeningAssets path minus the `$.opening.` prefix. */
function openingAssetSlot(path: string): string {
  return path.startsWith('$.opening.') ? path.slice('$.opening.'.length) : path
}

/**
 * Resolve a parsed draft's declared opening media against the uploads the
 * Forge asset endpoint stored for the draft. Pure: same input + same
 * stored uploads -> same resolved input.
 *
 * Every declared asset must have a stored upload for its slot, and the
 * stored bytes must match the declaration (validateOpeningAssetsAgainstPackage
 * is the single source of truth for the digest / size / total checks, in
 * opening.ts). A declared asset with no upload fails closed naming the
 * upload endpoint; a mismatch fails closed naming the check. A declared
 * asset that omits sizeBytes has it filled from the stored upload, so the
 * manifest and the package size check measure actual bytes.
 *
 * Callers that only parse a draft (create / patch) do NOT call this: a
 * draft may declare media before its bytes are uploaded. Generate,
 * validate, submit, approve, reject and publish all resolve, through
 * ForgeService.rederive / generate.
 */
export function resolveForgeOpeningAssets(input: ForgeDraftInput, stored: Map<string, ForgeStoredOpeningAsset>): ForgeDraftInput {
  if (!input.opening) return input
  const declared = collectOpeningAssets(input.opening)
  if (declared.length === 0) return input
  for (const {path} of declared) {
    const slot = openingAssetSlot(path)
    if (!stored.has(slot)) {
      fail(
        'FORGE_UNGENERATABLE',
        `Draft opening asset at ${slot} has no upload yet; upload it via POST /v1/forge/drafts/:id/assets`,
      )
    }
  }
  const files = new Map<string, {sha256: string; sizeBytes: number}>()
  for (const {asset, path} of declared) {
    const upload = stored.get(openingAssetSlot(path))!
    files.set(asset.path, {sha256: upload.sha256, sizeBytes: upload.sizeBytes})
  }
  const issues: Array<{path: string; code: string; message: string}> = []
  validateOpeningAssetsAgainstPackage(declared, files, (path, code, message) => issues.push({path, code, message}))
  if (issues.length > 0) {
    const first = issues[0]!
    fail('FORGE_UNGENERATABLE', `Draft opening asset ${first.code} at ${first.path}: ${first.message}`)
  }
  const resolved = structuredClone(input)
  for (const {asset, path} of collectOpeningAssets(resolved.opening)) {
    if (typeof asset.sizeBytes !== 'number') {
      asset.sizeBytes = stored.get(openingAssetSlot(path))!.sizeBytes
    }
  }
  return resolved
}

function recordSchemaFor(collection: ForgeDraftCollection): Record<string, unknown> {
  if (!collection.fields || collection.fields.length === 0) {
    return {
      type: 'object',
      required: ['id', 'title'],
      properties: {
        id: {type: 'string'},
        title: {type: 'string'},
      },
    }
  }
  const properties: Record<string, unknown> = {
    id: {type: 'string'},
    title: {type: 'string'},
  }
  const required: string[] = ['id', 'title']
  for (const field of collection.fields) {
    properties[field.name] = fieldSchemaFor(field)
    if (field.required) required.push(field.name)
  }
  return {type: 'object', required, properties}
}

function fieldSchemaFor(field: ForgeDraftField): Record<string, unknown> {
  switch (field.type) {
    case 'string':
      return {type: 'string', ...(field.maxLength !== undefined ? {maxLength: field.maxLength} : {maxLength: 500})}
    case 'number':
      return {type: 'number'}
    case 'boolean':
      return {type: 'boolean'}
    case 'date':
      return {type: 'string', format: 'date-time'}
    case 'enum':
      return {type: 'string', enum: [...field.enumValues!]}
  }
}


export function generateForgeModule(
  input: ForgeDraftInput,
  opts: {templatePin?: string; templateSourceCommit?: string} = {},
): ForgeGeneratedModule {
  const templatePin = opts.templatePin ?? FORGE_TEMPLATE_PIN
  const templateSourceCommit = opts.templateSourceCommit ?? FORGE_TEMPLATE_SOURCE_COMMIT
  const {moduleId, version, name, description} = input
  const sourceRepository = input.sourceRepository ?? FORGE_SOURCE_REPOSITORY
  const sourceCommit = input.sourceCommit ?? templateSourceCommit
  const releaseTag = `${moduleId}-v${version}`

  // MPS 1.0 frontend shape (packages/greenfield-product-standard/src/
  // frontend.ts): the validator allows only the documented root keys and
  // requires schema 'modula.frontend.1.0', frontendSchemaVersion '1.0.0',
  // mpsVersion '1.0-RC' | '1.0', a declarative entry view, a host runtime
  // range, and the complete host accessibility baseline. The previous shape
  // (schemaVersion/entryView keys, views without kind/root, no routes) was
  // rejected with MPS-FRONTEND-100, which made every Forge-published
  // module un-installable: install trust compares the signed statement
  // against the MPS ingestion + frontend rows, which never existed.
  // The route uses the module slug: a full module id contains dots, which
  // the MPS route grammar does not allow.
  const frontendSlug = moduleId.split('.').at(-1) ?? moduleId
  let frontendArtifact: Record<string, unknown> = {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/frontend.schema.json',
    schema: 'modula.frontend.1.0',
    frontendSchemaVersion: FORGE_FRONTEND_SCHEMA_VERSION,
    mpsVersion: FORGE_PRODUCT_STANDARD,
    productId: moduleId,
    releaseVersion: version,
    mode: 'declarative',
    entry: 'home',
    hostRuntime: {versionRange: '>=1.0.0'},
    routes: [{path: `/module/${frontendSlug}`, viewId: 'home'}],
    views: [{id: 'home', kind: 'collection', title: name, root: {type: 'recordList'}}],
    actions: [],
    accessibility: {
      declaration: 'host-baseline-with-product-semantics',
      screenReader: true,
      scalableText: true,
      keyboardNavigation: true,
      reduceMotion: true,
    },
  }
  let frontendBytes = Buffer.from(`${canonicalJsonStringify(frontendArtifact)}\n`, 'utf8')
  let frontendSha256 = sha256Hex(frontendBytes)
  if (!isLegacyModule(input)) {
    const templated = buildModuleFrontendArtifact(input, frontendSlug)
    frontendArtifact = templated.artifact
    frontendBytes = templated.bytes as Buffer<ArrayBuffer>
    frontendSha256 = templated.sha256
  }

  const productManifest: Record<string, unknown> = {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/product.schema.json',
    schema: FORGE_PRODUCT_SCHEMA,
    productStandard: FORGE_PRODUCT_STANDARD,
    identity: {id: moduleId, kind: 'module', version, displayName: {default: name}, slug: moduleId.split('.').at(-1), description},
    publisher: {id: FORGE_PUBLISHER_ID, displayName: FORGE_PUBLISHER_DISPLAY_NAME, website: FORGE_PUBLISHER_WEBSITE},
    source: {provider: 'github', repository: sourceRepository, commit: sourceCommit, manifestPath: 'modula.product.json'},
    licence: {spdx: 'MIT', evidence: ['LICENSE'], declaredByPublisher: true},
    release: {channel: 'development', builder: 'forge-codegen', provenance: {frontendSha256}},
    security: {baseline: 'mps-1.0', rawUserBearerForwarding: 'forbidden', crossProductDatabaseAccess: 'forbidden', arbitraryRemoteCode: 'forbidden-by-default'},
    compatibility: {productStandard: '^1.0.0-rc', greenfieldProtocol: 'greenfield.v1', host: '>=1.0.0', platforms: ['ios', 'android', 'web']},
    frontend: {
      mode: 'declarative',
      artifact: {path: 'frontend/frontend.manifest.json', mediaType: 'application/vnd.modula.frontend+json', sha256: frontendSha256, schemaVersion: FORGE_FRONTEND_SCHEMA_VERSION, entryView: 'home'},
    },
    permissions: input.permissions.map(({permission, reason}) => ({id: permission, reason, category: 'records', required: true, risk: classifyPermissionRisk(permission)})),
    capabilities: {provides: [], requires: [], requests: [], providerRoles: []},
    // Monetisation declaration (§2.1): the same block the adapter manifest
    // carries, so the product record and the module manifest can never
    // disagree about what the contribution earns. Absent means free.
    ...(input.monetisation ? {monetisation: structuredClone(input.monetisation)} : {}),
  }
  if (input.family) {
    productManifest.family = {
      id: mpsFamilyId(input.family.id),
      displayName: input.family.displayName,
      role: input.collections && input.collections.length > 0 ? 'root' : 'member',
    }
  }
  productManifest.capabilities = capabilitiesFor(input)
  const productManifestBytes = Buffer.from(`${canonicalJsonStringify(productManifest)}\n`, 'utf8')
  const productManifestSha256 = sha256Hex(productManifestBytes)

  const packageJson: Record<string, unknown> = {
    name: `@modula-mod/${moduleId.split('.').at(-1)}`,
    version,
    private: true,
    description,
    main: 'src/index.ts',
    license: 'MIT',
    modula: {manifest: './module.manifest.json'},
  }

  const collections = input.collections ?? []
  const browserExtension = input.browserExtensions?.[0]
  const manifestFunctions = [
    ...(input.functions ?? []).map(fn => ({
      id: `${moduleId}.function.${fn.id}`,
      title: fn.title,
      functionId: fn.id,
      version,
      inputSchema: {type: 'object'},
      outputSchema: {type: 'object'},
      requiredCapabilities: fn.capabilities ?? [],
      executionMode: fn.executionMode,
      mutating: fn.mutating,
      executionRequired: true,
    })),
    ...intelligenceEmittedFunctions(input, moduleId, version),
  ]
  const manifest = {
    manifestVersion: GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
    moduleId,
    name,
    description,
    version,
    standardVersion: FORGE_STANDARD_VERSION,
    sectionVersions: {
      ...createDefaultModuleSectionVersions(),
      ...(input.opening ? {onboarding: OPENING_SECTION_VERSION} : {}),
    },
    publisher: {publisherId: FORGE_PUBLISHER_ID, displayName: FORGE_PUBLISHER_DISPLAY_NAME, website: FORGE_PUBLISHER_WEBSITE},
    source: {provider: 'github', repository: sourceRepository, commit: sourceCommit, manifestPath: FORGE_MANIFEST_PATH, releaseTag, releaseAssetName: `${moduleId}-${version}.tgz`},
    license: {status: 'firstParty', evidenceIds: ['forge-generated-first-party']},
    trust: {requestedLevel: 'firstParty'},
    // Monetisation declaration (§2.1): emitted verbatim from the draft.
    // Absent means free; the agreement check (check 7) proves codegen
    // carried it unchanged into this manifest and the product manifest.
    ...(input.monetisation ? {monetisation: structuredClone(input.monetisation)} : {}),
    compatibility: {minimumGreenfieldVersion: '0.1.0', minimumModulaHostVersion: '0.1.0', protocolVersions: ['greenfield.v1'], platforms: ['server', 'web', 'ios', 'android']},
    permissions: input.permissions.map(({permission, reason}) => ({permission, reason, risk: classifyPermissionRisk(permission)})),
    dependencies: (input.dependencies ?? []).map(dependency => ({
      moduleId: dependency.moduleId,
      versionRange: dependency.versionRange,
      optional: dependency.optional ?? false,
      ...(dependency.reason !== undefined ? {reason: dependency.reason} : {}),
    })),
    contributions: {
      routes: [{id: `${moduleId}.route.home`, title: name, path: `/module/${moduleId}`, routeKind: 'module'}],
      ...surfaceContributions(moduleId, input),
      ...(collections.length
        ? {
            schemas: collections.map(collection => ({
              id: `${moduleId}.schema.${collection.id}`,
              title: collection.title,
              schemaRef: `${moduleId}.schema.${collection.id}`,
              collection: collection.id,
              defaultVisibility: 'private',
              ...(collection.fields !== undefined ? {schema: recordSchemaFor(collection)} : {}),
            })),
          }
        : {}),
      ...(manifestFunctions.length ? {functions: manifestFunctions} : {}),
      ...(input.newsroom?.length
        ? {
            newsroom: input.newsroom.map(editor => ({
              id: `${moduleId}.newsroom.${editor.editorId}`,
              title: editor.title,
              ...(editor.description !== undefined ? {description: editor.description} : {}),
              ...(editor.platforms !== undefined ? {platforms: editor.platforms} : {}),
              ...(editor.enabledByDefault !== undefined ? {enabledByDefault: editor.enabledByDefault} : {}),
              editorId: editor.editorId,
              kind: editor.kind,
              audience: editor.audience,
              blocks: [...editor.blocks],
            })),
          }
        : {}),
      ...(input.browserExtensions?.length && browserExtension
        ? {
            browserExtensions: input.browserExtensions.map(extension => ({
              id: `${moduleId}.browser.${extension.extensionId}`,
              title: extension.title,
              ...(extension.description !== undefined ? {description: extension.description} : {}),
              ...(extension.platforms !== undefined ? {platforms: extension.platforms} : {}),
              ...(extension.enabledByDefault !== undefined ? {enabledByDefault: extension.enabledByDefault} : {}),
              extensionId: extension.extensionId,
              matches: [...extension.matches],
              ...(extension.blockRules !== undefined ? {blockRules: [...extension.blockRules]} : {}),
              ...(extension.css !== undefined ? {css: extension.css} : {}),
              ...(extension.pageActions !== undefined ? {pageActions: [...extension.pageActions]} : {}),
              ...(extension.reader !== undefined ? {reader: {...extension.reader}} : {}),
            })),
          }
        : {}),
      ...(input.effects?.length
        ? {
            effects: input.effects.map(effect => ({
              id: `${moduleId}.effect.${effect.effectId}`,
              title: effect.title,
              description: effect.description,
              effectId: effect.effectId,
              category: effect.category,
              spec: effect.spec,
              ...(effect.previewAssetUrl !== undefined ? {previewAssetUrl: effect.previewAssetUrl} : {}),
              ...(effect.surfaces !== undefined ? {surfaces: [...effect.surfaces]} : {}),
            })),
          }
        : {}),
      ...(input.effects?.length
        ? {
            effects: input.effects.map(effect => ({
              id: `${moduleId}.effect.${effect.effectId}`,
              title: effect.title,
              description: effect.description,
              effectId: effect.effectId,
              category: effect.category,
              spec: effect.spec,
              ...(effect.previewAssetUrl !== undefined ? {previewAssetUrl: effect.previewAssetUrl} : {}),
              ...(effect.surfaces !== undefined ? {surfaces: [...effect.surfaces]} : {}),
            })),
          }
        : {}),
    },
    // The top-level `browser` section is the canonical runtime source the
    // catalogue projection reads; the contribution entry is the Forge/review
    // record. Forge v1 emits one browser extension per module (parse fails
    // closed on more), so the section is that entry's declaration, with the
    // module-level display fields derived from the Forge publisher and the
    // entry itself.
    ...(browserExtension
      ? {
          browser: {
            matches: [...browserExtension.matches],
            ...(browserExtension.blockRules !== undefined ? {blockRules: [...browserExtension.blockRules]} : {}),
            ...(browserExtension.css !== undefined ? {css: browserExtension.css} : {}),
            ...(browserExtension.pageActions !== undefined ? {pageActions: [...browserExtension.pageActions]} : {}),
            ...(browserExtension.reader !== undefined ? {reader: {...browserExtension.reader}} : {}),
            publisherName: FORGE_PUBLISHER_DISPLAY_NAME,
            summary: browserExtension.description ?? browserExtension.title,
          },
        }
      : {}),
    // The opening experience rides as the typed `onboarding` section
    // (Standard 2.1.0): the draft's grouped v1 blocks become
    // `onboarding.items[]` in canonical order, with the section versioned
    // 2.1.0. Text-only until the asset endpoint lands (parse refuses media),
    // so the emitted items never reference a file the package lacks.
    ...(input.opening
      ? {
          onboarding: {
            version: OPENING_SECTION_VERSION,
            items: openingItemsFromGrouped(input.opening),
          },
        }
      : {}),
    ...(input.family ? {family: {...input.family}} : {}),
    ...(input.bindings?.length || input.grants?.length ? {familyBindings: familyBindingsFor(input)} : {}),
    dependencyGraph: {
      version: '2.0.0',
      requires: (input.dependencies ?? []).filter(dependency => !dependency.optional).map(dependency => ({
        moduleId: dependency.moduleId,
        versionRange: dependency.versionRange,
        ...(dependency.reason !== undefined ? {reason: dependency.reason} : {}),
      })),
      optional: (input.dependencies ?? []).filter(dependency => dependency.optional).map(dependency => ({
        moduleId: dependency.moduleId,
        versionRange: dependency.versionRange,
        ...(dependency.reason !== undefined ? {reason: dependency.reason} : {}),
      })),
      recommended: [], conflicts: [], replaces: [], provides: [],
    },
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
      version,
      kind: 'module',
      targets: [],
      extensionPoints: (input.extensionPoints ?? []).map(point => ({
        id: point.id,
        title: point.title ?? point.id.split('.').at(-1) ?? point.id,
        contributionKinds: [...point.contributionKinds],
        ...(point.requiredCapability ? {requiredCapability: point.requiredCapability} : {}),
        ...(point.maxContributions !== undefined ? {maxContributions: point.maxContributions} : {}),
      })),
      contributions: [],
      retention: {defaultMode: 'KEEP_DATA', supportsUserChoice: true},
      graphPolicy: {maxDepth: 16, maxNodes: 256},
    },
    integrity: {manifestSha256: '', releaseSha256: ''},
  } as unknown as GreenfieldModuleManifest

  // Package bytes first (both integrity fields blank), then bind the digests.
  const packageBytes = Buffer.from(
    canonicalJsonStringify({manifest, product: productManifest, package: packageJson}),
    'utf8',
  )
  const packageSha256 = sha256Hex(packageBytes)
  manifest.integrity.releaseSha256 = packageSha256
  manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})

  return {
    manifest,
    productManifest,
    productManifestBytes,
    productManifestSha256,
    frontendArtifact,
    frontendBytes,
    frontendSha256,
    packageJson,
    packageBytes,
    packageSha256,
    files: [],
    contributionType: 'module' as const,
    templatePin,
    templateSourceCommit,
  }
}


export function packageBytesForStoredManifest(
  manifest: GreenfieldModuleManifest,
  productManifest: Record<string, unknown>,
  packageJson: Record<string, unknown>,
): Buffer {
  const blanked = {...manifest, integrity: {...manifest.integrity, manifestSha256: '', releaseSha256: ''}}
  return Buffer.from(canonicalJsonStringify({manifest: blanked, product: productManifest, package: packageJson}), 'utf8')
}


/**
 * The v5 byte-equality rule (B2): a draft is legacy iff it uses the
 * `records` template and declares none of the v6 fields. A legacy draft
 * runs the exact v5 code path in generateForgeModule and produces the
 * exact v5 bytes. Any v6 field — fields, dashboard, scoring, family,
 * bindings, links, grants — takes the template-aware path.
 */
export function isLegacyModule(input: ForgeDraftInput): boolean {
  return (
    (input.template ?? 'records') === 'records' &&
    !input.family &&
    !(input.bindings?.length ?? 0) &&
    !(input.links?.length ?? 0) &&
    !(input.grants?.length ?? 0) &&
    !input.dashboard &&
    !input.scoring &&
    !(input.collections ?? []).some(collection => collection.fields !== undefined && collection.fields.length > 0)
  )
}

/**
 * Template-aware frontend artifact for a non-legacy module draft. Mirrors
 * the v5 artifact's root keys exactly (the MPS frontend validator allows
 * only the documented root keys) and adds: one `collection-<id>` view per
 * collection, one `form-<id>` view per collection with declared fields,
 * a `dashboard` view when dashboard.cards is present, and a
 * `document-<id>` detail view for the document template. Actions are
 * declared per collection (`record.create` with the collection as
 * recordType) so the buttons that reference them pass MPS-FRONTEND-116.
 */
export function buildModuleFrontendArtifact(
  input: ForgeDraftInput,
  frontendSlug: string,
): {artifact: Record<string, unknown>; bytes: Buffer; sha256: string} {
  const {moduleId, version, name} = input
  const collections = input.collections ?? []
  const views: Array<Record<string, unknown>> = [
    {id: 'home', kind: 'collection', title: name, root: {type: 'recordList'}},
  ]
  const actions: Array<Record<string, unknown>> = []
  const routes: Array<Record<string, unknown>> = [{path: `/module/${frontendSlug}`, viewId: 'home'}]
  for (const collection of collections) {
    actions.push({
      id: `create-${collection.id}`,
      family: 'record.create',
      label: `New ${collection.title}`,
      recordType: collection.id,
    })
    views.push({
      id: `collection-${collection.id}`,
      kind: 'collection',
      title: collection.title,
      root: {
        type: 'recordList',
        collection: collection.id,
        children: [{type: 'button', actionId: `create-${collection.id}`}],
      },
    })
    routes.push({path: `/module/${frontendSlug}/${collection.id}`, viewId: `collection-${collection.id}`})
    if (collection.fields !== undefined && collection.fields.length > 0) {
      views.push({
        id: `form-${collection.id}`,
        kind: 'form',
        title: `New ${collection.title}`,
        root: {
          type: 'stack',
          collection: collection.id,
          children: [
            ...collection.fields.map(field => ({
              type: 'field',
              field: {id: field.name, label: field.name, kind: field.type},
              ...(field.required ? {required: true} : {}),
            })),
            {type: 'button', actionId: `create-${collection.id}`},
          ],
        },
      })
      routes.push({path: `/module/${frontendSlug}/${collection.id}/new`, viewId: `form-${collection.id}`})
    }
    if (input.template === 'document') {
      views.push({
        id: `document-${collection.id}`,
        kind: 'detail',
        title: collection.title,
        root: {
          type: 'stack',
          collection: collection.id,
          children: [
            {type: 'text', text: collection.title},
            {type: 'field', field: {id: 'body', label: 'body', kind: 'string'}},
          ],
        },
      })
      routes.push({path: `/module/${frontendSlug}/${collection.id}/document`, viewId: `document-${collection.id}`})
    }
  }
  if (input.dashboard) {
    views.push({
      id: 'dashboard',
      kind: 'dashboard',
      title: 'Dashboard',
      root: {
        type: 'stack',
        children: input.dashboard.cards.map(card => ({
          type: 'section',
          title: card.title,
          collection: card.collection,
          aggregate: card.aggregate,
          ...(card.field !== undefined ? {field: card.field} : {}),
          children: [{type: 'text', text: card.title}],
        })),
      },
    })
    routes.push({path: `/module/${frontendSlug}/dashboard`, viewId: 'dashboard'})
  }
  const artifact: Record<string, unknown> = {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/frontend.schema.json',
    schema: 'modula.frontend.1.0',
    frontendSchemaVersion: FORGE_FRONTEND_SCHEMA_VERSION,
    mpsVersion: FORGE_PRODUCT_STANDARD,
    productId: moduleId,
    releaseVersion: version,
    mode: 'declarative',
    entry: 'home',
    hostRuntime: {versionRange: '>=1.0.0'},
    routes,
    views,
    actions,
    accessibility: {
      declaration: 'host-baseline-with-product-semantics',
      screenReader: true,
      scalableText: true,
      keyboardNavigation: true,
      reduceMotion: true,
    },
  }
  const bytes = Buffer.from(`${canonicalJsonStringify(artifact)}\n`, 'utf8') as Buffer
  return {artifact, bytes, sha256: sha256Hex(bytes)}
}

/**
 * MPS capabilities for a module's product manifest. `requires` is the
 * capability grammar for this module's own bindings (one entry per
 * (collection, capability) pair, draft order, deduped); `provides` is
 * the same grammar for the grants this module declares to the family.
 * The binding capability ⊆ own-permissions rule applies only to
 * module/plugin: a panel or extension binding is a scoped family grant,
 * not a permission the binder holds.
 */
export function capabilitiesFor(input: ForgeDraftInput): Record<string, unknown> {
  const requires: string[] = []
  const seenRequires = new Set<string>()
  for (const binding of input.bindings ?? []) {
    for (const capability of binding.capabilities) {
      const entry = `${capability}:${binding.collection}`
      if (!seenRequires.has(entry)) {
        seenRequires.add(entry)
        requires.push(entry)
      }
    }
  }
  const provides: string[] = []
  const seenProvides = new Set<string>()
  for (const grant of input.grants ?? []) {
    const entry = `records.${grant.mode}:${grant.collection}`
    if (!seenProvides.has(entry)) {
      seenProvides.add(entry)
      provides.push(entry)
    }
  }
  return {provides, requires, requests: [], providerRoles: []}
}

/**
 * The `familyBindings` section of a module manifest: the module's own
 * bindings plus the mirror grants it declares to the family. A binding's
 * `target` is the owner module id (the collection's owner prefix).
 */
export function familyBindingsFor(input: ForgeDraftInput): Array<Record<string, unknown>> {
  const bindings: Array<Record<string, unknown>> = []
  for (const binding of input.bindings ?? []) {
    bindings.push({
      target: binding.collection.split('.').slice(0, -1).join('.'),
      collection: binding.collection,
      mode: binding.mode,
      via: binding.via,
      ...(binding.functionId !== undefined ? {functionId: binding.functionId} : {}),
      ...(binding.actionId !== undefined ? {actionId: binding.actionId} : {}),
      capabilities: [...binding.capabilities],
    })
  }
  for (const grant of input.grants ?? []) {
    bindings.push({
      target: grant.grantedTo,
      collection: grant.collection,
      mode: grant.mode,
      via: grant.via,
      grant: true,
    })
  }
  return bindings
}

/** Navigation-registry items for a module's declared links. */
export function navigationLinkItems(input: ForgeDraftInput): Array<Record<string, unknown>> {
  return (input.links ?? []).map(link => ({
    id: `${input.moduleId}.link.${link.target.split('.').at(-1)}`,
    title: link.label,
    route: link.route,
    deepLink: deepLinkFor(link.target, link.route),
    target: link.target,
    ...(link.context !== undefined ? {context: {...link.context}} : {}),
  }))
}

/**
 * The intelligence template's emitted functions. `score-record` scores a
 * record against the draft's deterministic rules (server, mutating only
 * in the sense that it writes the score back — declared host so the
 * host runs it against the record store); `suggest-next-step` is the
 * deterministic suggestion function. Both are emitted by codegen, never
 * declared in the draft, so a draft cannot smuggle in an arbitrary
 * function under the intelligence template.
 */
export function intelligenceEmittedFunctions(
  input: ForgeDraftInput,
  moduleId: string,
  version: string,
): Array<Record<string, unknown>> {
  if (input.template !== 'intelligence') return []
  const functions: Array<Record<string, unknown>> = []
  if (input.scoring) {
    functions.push({
      id: `${moduleId}.function.score-record`,
      title: 'Score record',
      functionId: 'score-record',
      version,
      inputSchema: {type: 'object'},
      outputSchema: {type: 'object'},
      requiredCapabilities: ['records.read'],
      executionMode: 'server',
      mutating: false,
      executionRequired: true,
    })
  }
  if ((input.scoring as ForgeDraftModuleScoring | undefined)?.suggest) {
    functions.push({
      id: `${moduleId}.function.suggest-next-step`,
      title: 'Suggest next step',
      functionId: 'suggest-next-step',
      version,
      inputSchema: {type: 'object'},
      outputSchema: {type: 'object'},
      requiredCapabilities: ['records.read'],
      executionMode: 'server',
      mutating: false,
      executionRequired: true,
    })
  }
  return functions
}

/** The minimal per-member facts the family-links check needs. */
export type ForgeFamilyMember = {
  moduleId: string
  contributionType: ForgeContributionType
  family?: ForgeDraftFamily
  bindings?: ForgeDraftBinding[]
  links?: ForgeDraftLink[]
  grants?: ForgeDraftGrant[]
  collections?: Array<{id: string; fields?: string[]}>
  functions?: Array<{id: string; mutating: boolean}>
  /** Routes the member emits (navigation-registry routes + module routes), for link check 4. */
  routes?: string[]
  /** Action ids the member emits (plugin template actions), for via:action resolution. */
  actions?: string[]
  /** The draft version (for host versionRange checks). */
  version?: string
  /** Tool members: the declared host + host capabilities + contributions + operations. */
  host?: ForgeDraftToolHost
  hostCapabilities?: ForgeDraftHostCapability[]
  contributions?: ForgeDraftToolContribution[]
  operations?: ForgeDraftToolOperation[]
  /** Module hosts: the extension points tools may attach to. */
  extensionPoints?: ForgeDraftExtensionPoint[]
  /** Module hosts: verbatim permission strings. */
  permissions?: string[]
  /** Tool members whose host is a published release: the host surface. */
  hostSurface?: ForgeHostSurface
}

function bindingOwner(collection: string): string {
  return collection.split('.').slice(0, -1).join('.')
}

function bindingCollectionId(collection: string): string {
  return collection.split('.').at(-1) ?? collection
}

function routeTemplate(route: string): string {
  return route.replace(/\{[^}]+\}/g, '{}')
}

/**
 * Self checks for one family member (design §2.5, the checks that need
 * no sibling: family identity well-formed, binding/link grammar, grants
 * well-formed and self-consistent). Cross-member resolution lives in
 * validateFamilyLinks.
 */
export function validateFamilyMemberSelf(member: ForgeFamilyMember): string[] {
  const failures: string[] = []
  if (member.family) {
    if (typeof member.family.id !== 'string' || member.family.id.length < 1 || member.family.id.length > 120) {
      failures.push(`Family id must be 1..120 characters`)
    }
    if (typeof member.family.displayName !== 'string' || member.family.displayName.length < 1 || member.family.displayName.length > 80) {
      failures.push(`Family displayName must be 1..80 characters`)
    }
  }
  for (const binding of member.bindings ?? []) {
    const owner = bindingOwner(binding.collection)
    if (owner === member.moduleId) {
      if (!member.collections?.some(collection => collection.id === bindingCollectionId(binding.collection))) {
        failures.push(`Binding to ${binding.collection} names a collection this member does not declare`)
      }
      if (binding.via === 'function' && !member.functions?.some(fn => fn.id === binding.functionId)) {
        failures.push(`Binding to ${binding.collection} via function '${binding.functionId}' names a function this member does not declare`)
      }
      if (binding.via === 'action' && !member.actions?.includes(binding.actionId ?? '')) {
        failures.push(`Binding to ${binding.collection} via action '${binding.actionId}' names an action this member does not declare`)
      }
    }
  }
  for (const link of member.links ?? []) {
    if (link.target === member.moduleId) {
      failures.push(`Link '${link.label}' targets its own member (${member.moduleId}); links point at other family members`)
    }
    if (!isCanonicalForgeLinkRoute(link.target, link.route)) {
      failures.push(`Link '${link.label}' route must be the canonical /module/${link.target} path`)
    }
    for (const [key, value] of Object.entries(link.context ?? {})) {
      if (!PLACEHOLDER.test(value)) {
        failures.push(`Link '${link.label}' context.${key} must be a {placeholder} reference, not a literal`)
      }
    }
  }
  const seenGrants = new Set<string>()
  for (const grant of member.grants ?? []) {
    if (bindingOwner(grant.collection) !== member.moduleId) {
      failures.push(`Grant on ${grant.collection} names a collection this member does not own`)
    }
    if (!member.collections?.some(collection => collection.id === bindingCollectionId(grant.collection))) {
      failures.push(`Grant on ${grant.collection} names a collection this member does not declare`)
    }
    const key = `${grant.collection}|${grant.grantedTo}|${grant.mode}|${grant.via}`
    if (seenGrants.has(key)) failures.push(`Duplicate grant: ${key}`)
    seenGrants.add(key)
  }
  return failures
}

/**
 * Family-links validation (design §2.5, checks 1–7) over a whole family
 * set. Pure: no DB, no network. Fails closed — every failure names the
 * member and the rule.
 *
 * 1. Shared family identity: every member declares the same family id
 *    and displayName.
 * 2. Binding targets exist: the owner module is in the set and declares
 *    the collection.
 * 3. Binding access rules: the capability is granted by the target
 *    (the target's declared grants cover it), and a write never rides
 *    records.
 * 4. Link targets exist and emit the route.
 * 5. No cycles among via:function bindings.
 * 6. Grants match bindings exactly: per owner, the declared grants are
 *    exactly the (collection, grantedTo, mode, via) pairs other members
 *    bind to it — no more, no less.
 * 7. Link context placeholders resolve: each {placeholder} is
 *    {record.id} or {record.<field>} where <field> is a field of the
 *    source collection (or of the target's collection when the link
 *    rides a binding).
 */
export function validateFamilyLinks(members: ForgeFamilyMember[]): string[] {
  const failures: string[] = []
  if (members.length === 0) return ['Family set is empty']
  const byId = new Map(members.map(member => [member.moduleId, member]))
  const familyId = members[0]!.family?.id
  const familyDisplayName = members[0]!.family?.displayName
  for (const member of members) {
    failures.push(...validateFamilyMemberSelf(member).map(message => `${member.moduleId}: ${message}`))
    if (!member.family) {
      failures.push(`${member.moduleId}: member declares no family`)
      continue
    }
    if (member.family.id !== familyId) {
      failures.push(`${member.moduleId}: family id '${member.family.id}' does not match the family '${familyId}'`)
    }
    if (member.family.displayName !== familyDisplayName) {
      failures.push(`${member.moduleId}: family displayName '${member.family.displayName}' does not match '${familyDisplayName}'`)
    }
  }
  // 2 + 3: binding targets exist and are granted.
  for (const member of members) {
    for (const binding of member.bindings ?? []) {
      const owner = bindingOwner(binding.collection)
      const collectionId = bindingCollectionId(binding.collection)
      const target = byId.get(owner)
      if (!target) {
        failures.push(`${member.moduleId}: binding to ${binding.collection} names an owner (${owner}) that is not in the family`)
        continue
      }
      if (owner === member.moduleId) {
        failures.push(`${member.moduleId}: binding to ${binding.collection} binds to its own collection; a member reads its own records directly, never through a binding`)
        continue
      }
      if (!target.collections?.some(collection => collection.id === collectionId)) {
        failures.push(`${member.moduleId}: binding to ${binding.collection} names a collection '${collectionId}' the owner ${owner} does not declare`)
        continue
      }
      if (binding.mode === 'write' && binding.via === 'records') {
        failures.push(`${member.moduleId}: binding to ${binding.collection} cannot write via records`)
      }
      if (binding.via === 'function' && !target.functions?.some(fn => fn.id === binding.functionId)) {
        failures.push(`${member.moduleId}: binding to ${binding.collection} via function '${binding.functionId}' names a function ${owner} does not declare`)
      }
      // An action binding rides the binding member's own mutating
      // action (a plugin declares it in its manifest); the owner
      // module never declares plugin actions. Skip when the member's
      // actions are unknown (not yet enriched from its manifest).
      if (binding.via === 'action' && member.actions !== undefined && !member.actions.includes(binding.actionId ?? '')) {
        failures.push(`${member.moduleId}: binding to ${binding.collection} via action '${binding.actionId}' names an action ${member.moduleId} does not declare`)
      }
      const granted = (target.grants ?? []).some(
        grant => grant.collection === binding.collection && grant.grantedTo === member.moduleId && grant.mode === binding.mode && grant.via === binding.via,
      )
      if (!granted) {
        failures.push(`${member.moduleId}: binding to ${binding.collection} (${binding.mode} via ${binding.via}) is not granted by ${owner}`)
      }
    }
  }
  // 4: link targets exist and emit the route.
  for (const member of members) {
    for (const link of member.links ?? []) {
      const target = byId.get(link.target)
      if (!target) {
        failures.push(`${member.moduleId}: link '${link.label}' targets ${link.target}, which is not in the family`)
        continue
      }
      const emitted = (target.routes ?? []).map(routeTemplate)
      if (!emitted.includes(routeTemplate(link.route))) {
        failures.push(`${member.moduleId}: link '${link.label}' route '${link.route}' is not emitted by ${link.target}`)
      }
    }
  }
  // 5: no cycles among via:function bindings (a function binding chains
  // into the target's functions, so a cycle would loop forever).
  {
    const edges = new Map<string, string[]>()
    for (const member of members) {
      for (const binding of member.bindings ?? []) {
        if (binding.via !== 'function') continue
        const owner = bindingOwner(binding.collection)
        if (owner === member.moduleId) continue
        edges.set(member.moduleId, [...(edges.get(member.moduleId) ?? []), owner])
      }
    }
    const visited = new Set<string>()
    const onStack = new Set<string>()
    const visit = (id: string): string[] | null => {
      visited.add(id)
      onStack.add(id)
      for (const next of edges.get(id) ?? []) {
        if (!visited.has(next)) {
          const cycle = visit(next)
          if (cycle) return [id, ...cycle]
        } else if (onStack.has(next)) {
          return [id, next]
        }
      }
      onStack.delete(id)
      return null
    }
    for (const member of members) {
      if (!visited.has(member.moduleId)) {
        const cycle = visit(member.moduleId)
        if (cycle) failures.push(`via:function binding cycle: ${cycle.join(' -> ')}`)
      }
    }
  }
  // 6: grants match bindings exactly, per owner.
  for (const owner of members) {
    const declared = new Set(
      (owner.grants ?? []).map(grant => `${grant.collection}|${grant.grantedTo}|${grant.mode}|${grant.via}`),
    )
    const bound = new Set<string>()
    for (const member of members) {
      if (member.moduleId === owner.moduleId) continue
      for (const binding of member.bindings ?? []) {
        if (bindingOwner(binding.collection) === owner.moduleId) {
          bound.add(`${binding.collection}|${member.moduleId}|${binding.mode}|${binding.via}`)
        }
      }
    }
    for (const key of declared) {
      if (!bound.has(key)) failures.push(`${owner.moduleId}: declared grant ${key} has no matching binding in the family`)
    }
    for (const key of bound) {
      if (!declared.has(key)) failures.push(`${owner.moduleId}: binding ${key} has no matching declared grant`)
    }
  }
  // 8 + 9: a tool's host binding resolves, and the family fails when
  // a tool's host is removed (design §2.5). The host resolves from
  // the family set (surface built from the host member) or from the
  // tool member's published-release surface. A tool WITH a family
  // whose host is a published release (never a family member) fails
  // with FORGE_FAMILY_HOST_MISMATCH; a tool whose host is in neither
  // place fails with FORGE_FAMILY_HOST_REMOVED.
  for (const member of members) {
    if (member.contributionType !== 'tool' || !member.host) continue
    const hostMember = byId.get(member.host.moduleId)
    const hostSurface = member.hostSurface ?? (hostMember ? hostSurfaceFromMember(hostMember) : undefined)
    if (!hostSurface) {
      failures.push(`FORGE_FAMILY_HOST_REMOVED: tool ${member.moduleId} host ${member.host.moduleId} is not in the family`)
      continue
    }
    if (member.family && !hostMember && member.hostSurface) {
      failures.push(`FORGE_FAMILY_HOST_MISMATCH: tool ${member.moduleId} declares family '${member.family.id}' but its host ${member.host.moduleId} is a published release, not a family member`)
    }
    if (hostSurface.kind !== 'module') {
      failures.push(`${member.moduleId}: tool host ${member.host.moduleId} is a ${hostSurface.kind}; v1 tool hosts are modules`)
    }
    if (hostSurface.version && !satisfiesSemverRange(hostSurface.version, member.host.versionRange)) {
      failures.push(`${member.moduleId}: host ${member.host.moduleId} version ${hostSurface.version} does not satisfy ${member.host.versionRange}`)
    }
    if (member.family && hostMember?.family && member.family.id !== hostMember.family.id) {
      failures.push(`${member.moduleId}: tool family '${member.family.id}' does not match its host's family '${hostMember.family.id}'`)
    }
    for (const contribution of member.contributions ?? []) {
      const point = hostSurface.extensionPoints.find(p => p.id === contribution.extensionPoint)
      if (!point) {
        failures.push(`${member.moduleId}: contribution ${contribution.id} targets extension point ${contribution.extensionPoint}, which the host does not declare`)
        continue
      }
      if (!point.contributionKinds.includes(contribution.kind)) {
        failures.push(`${member.moduleId}: contribution ${contribution.id} kind ${contribution.kind} is not accepted by host point ${point.id}`)
      }
      if (point.maxContributions !== undefined) {
        const familyToPoint = members
          .filter(m => m.contributionType === 'tool')
          .flatMap(m => m.contributions ?? [])
          .filter(c => c.extensionPoint === point.id).length
        if (familyToPoint > point.maxContributions) {
          failures.push(`${member.moduleId}: host point ${point.id} maxContributions ${point.maxContributions} exceeded by the family set`)
        }
      }
    }
    for (const binding of member.bindings ?? []) {
      if (binding.functionId !== undefined && !hostSurface.functions.some(f => f.id === binding.functionId)) {
        failures.push(`${member.moduleId}: binding to ${binding.collection} via function '${binding.functionId}' names a function the host does not declare`)
      }
    }
    const pointCapabilities = new Set<string>()
    for (const contribution of member.contributions ?? []) {
      const point = hostSurface.extensionPoints.find(p => p.id === contribution.extensionPoint)
      if (point?.requiredCapability) pointCapabilities.add(point.requiredCapability)
      if (contribution.requiredCapability) pointCapabilities.add(contribution.requiredCapability)
    }
    for (const permission of member.permissions ?? []) {
      if (!hostSurface.permissions.includes(permission) && !pointCapabilities.has(permission)) {
        failures.push(`${member.moduleId}: permission ${permission} is outside the host scope`)
      }
    }
    for (const capability of member.hostCapabilities ?? []) {
      if (capability.id !== 'ai.generate') {
        failures.push(`${member.moduleId}: host capability ${capability.id} is not available in v1 (only ai.generate)`)
      }
    }
  }
  // 7: link context placeholders resolve against a declared field.
  for (const member of members) {
    const sourceFields = new Set<string>()
    for (const collection of member.collections ?? []) {
      for (const field of collection.fields ?? []) sourceFields.add(field)
    }
    for (const link of member.links ?? []) {
      for (const [key, value] of Object.entries(link.context ?? {})) {
        const match = /^\{record\.([a-z][a-z0-9_]*)\}$/.exec(value)
        if (!match) {
          failures.push(`${member.moduleId}: link '${link.label}' context.${key} '${value}' is not a {record.<field>} reference`)
          continue
        }
        const field = match[1]!
        if (field !== 'id' && field !== 'title' && !sourceFields.has(field)) {
          failures.push(`${member.moduleId}: link '${link.label}' context.${key} references field '${field}', which this member does not declare`)
        }
      }
    }
  }
  return failures
}

/** Build a family-member summary from a parsed draft input. */
export function familyMemberFromDraft(input: ForgeDraftInput): ForgeFamilyMember {
  return {
    moduleId: input.moduleId,
    contributionType: input.contributionType,
    version: input.version,
    ...(input.host ? {host: {...input.host}} : {}),
    ...(input.hostCapabilities ? {hostCapabilities: input.hostCapabilities} : {}),
    ...(input.contributions ? {contributions: input.contributions} : {}),
    ...(input.operations ? {operations: input.operations} : {}),
    ...(input.extensionPoints ? {extensionPoints: input.extensionPoints} : {}),
    ...(input.permissions ? {permissions: input.permissions.map(p => p.permission)} : {}),
    ...(input.family ? {family: {...input.family}} : {}),
    ...(input.bindings ? {bindings: input.bindings} : {}),
    ...(input.links ? {links: input.links} : {}),
    ...(input.grants ? {grants: input.grants} : {}),
    ...(input.collections
      ? {
          collections: input.collections.map(collection => ({
            id: collection.id,
            ...(collection.fields ? {fields: collection.fields.map(field => field.name)} : {}),
          })),
        }
      : {}),
    ...(input.functions ? {functions: input.functions.map(fn => ({id: fn.id, mutating: fn.mutating}))} : {}),
  }
}

/**
 * Family-set validation over parsed drafts (design §2.5). The caller
 * supplies the generated manifests' emitted routes/actions when they
 * are known; without them, link-route and action checks are skipped
 * (the per-member self checks still run).
 */
export function validateFamilySet(
  members: ForgeFamilyMember[],
): {passed: boolean; failures: string[]} {
  const failures = validateFamilyLinks(members)
  return {passed: failures.length === 0, failures}
}

export type ForgeValidationCheck = {
  id: string
  name: string
  passed: boolean
  failures: string[]
  /** Optional structured detail for reviewers (e.g. the dependencies check lists every declared dependency). */
  details?: unknown
}

export type ForgeValidationResult = {
  passed: boolean
  checks: ForgeValidationCheck[]
  packageSha256: string
}

export function validateGeneratedModule(input: ForgeDraftInput, generated: ForgeGeneratedModule): ForgeValidationResult {
  const checks: ForgeValidationCheck[] = []
  const check = (id: string, name: string, failures: string[]) => {
    checks.push({id, name, passed: failures.length === 0, failures})
  }

  // 1. MP02 contract — the live manifest validator, plus the Forge policy
  // the validator does not enforce: no remote/community function modes,
  // no network access in a generated module.
  {
    const failures: string[] = []
    const result = validateGreenfieldModuleManifest(generated.manifest)
    for (const issue of result.issues) failures.push(`${issue.code} at ${issue.path}: ${issue.message}`)
    for (const fn of generated.manifest.contributions?.functions ?? []) {
      if ('executionMode' in fn && (fn.executionMode === 'remote' || fn.executionMode === 'community')) {
        failures.push(`MP02 function mode '${fn.executionMode}' is not allowed in a generated module (remote is disabled by default, community is unsupported)`)
      }
    }
    for (const {permission} of input.permissions) {
      if (permission.startsWith('network:')) {
        failures.push(`MP02 network permission '${permission}' is not allowed in a generated module (no network access in Forge v1)`)
      }
    }
    check('mp02-contract', 'MP02 contract', failures)
  }

  // 2. Module standard — the pinned live contract, Standard 2.1.0, plus
  // the MPS 1.0 product contract. `productUiVersion` is not a field
  // anywhere in this repo: the product version is productStandard +
  // schema, and the frontend contract version is the artifact's
  // schemaVersion. A missing or unknown value in any of them fails here.
  {
    const failures: string[] = []
    const manifest = generated.manifest as unknown as Record<string, unknown>
    if (manifest.manifestVersion !== GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION) {
      failures.push(`manifestVersion must be 2, got ${String(manifest.manifestVersion)}`)
    }
    if (manifest.standardVersion !== FORGE_STANDARD_VERSION) {
      failures.push(`standardVersion must be ${FORGE_STANDARD_VERSION}, got ${String(manifest.standardVersion)}`)
    }
    if (!manifest.sectionVersions || typeof manifest.sectionVersions !== 'object') {
      failures.push('sectionVersions is required for a Standard 2 manifest')
    }
    const product = generated.productManifest
    if (product.productStandard !== FORGE_PRODUCT_STANDARD) {
      failures.push(`productStandard must be ${FORGE_PRODUCT_STANDARD}, got ${String(product.productStandard)}`)
    }
    if (product.schema !== FORGE_PRODUCT_SCHEMA) {
      failures.push(`product schema must be ${FORGE_PRODUCT_SCHEMA}, got ${String(product.schema)}`)
    }
    const artifact = (product.frontend as {artifact?: {path?: unknown; mediaType?: unknown; sha256?: unknown; schemaVersion?: unknown; entryView?: unknown} | undefined} | undefined)?.artifact
    if (artifact?.schemaVersion !== FORGE_FRONTEND_SCHEMA_VERSION) {
      failures.push(`frontend artifact schemaVersion must be ${FORGE_FRONTEND_SCHEMA_VERSION}, got ${String(artifact?.schemaVersion)}`)
    }
    // The generated frontend artifact must pass the MPS 1.0 frontend
    // validator itself: a skew here used to ship (MPS-FRONTEND-100) and
    // made every Forge-published module un-installable, because install
    // trust compares the signed statement against the MPS ingestion +
    // frontend rows. Validating here catches that class of defect at
    // Forge validate time instead of at install time.
    if (artifact) {
      const frontendResult = validateMpsFrontendArtifact({
        bytes: generated.frontendBytes,
        metadata: {
          path: String(artifact.path ?? ''),
          mediaType: 'application/vnd.modula.frontend+json',
          sha256: String(artifact.sha256 ?? ''),
          schemaVersion: String(artifact.schemaVersion ?? ''),
          entryView: artifact.entryView ? String(artifact.entryView) : undefined,
        },
        productId: input.moduleId,
        version: input.version,
        mode: 'declarative',
      })
      for (const diagnostic of frontendResult.diagnostics) {
        failures.push(`frontend artifact: ${diagnostic.code}: ${diagnostic.message}`)
      }
    } else {
      failures.push('frontend artifact is missing from the product manifest')
    }
    check('module-standard', 'Module Standard 2.1.0 + MPS 1.0 product contract', failures)
  }

  // 3. Permission scheme — every declared permission must exist in the
  // catalogue scheme, validated as community-safe even though the publisher
  // is first-party (the strictest posture; DIMON, restricted system
  // permissions and network access are all refused here).
  {
    const failures: string[] = []
    for (const {permission, reason} of input.permissions) {
      if (!isSupportedModulePermission(permission)) {
        failures.push(`Unknown module permission: ${permission}`)
        continue
      }
      for (const error of validatePermissionRequest({permission, reason}, {firstParty: false, community: true})) {
        failures.push(error)
      }
      if (permission.startsWith('network:')) failures.push(`Network permission not allowed in a generated module: ${permission}`)
      if (permission.startsWith('dimon:')) failures.push(`Reserved DIMON permission not allowed in a generated module: ${permission}`)
    }
    check('permission-scheme', 'Permission scheme', failures)
  }

  // 4. Size — both limits reported; the 10 MiB generator limit binds.
  {
    const failures: string[] = []
    const bytes = generated.packageBytes.length
    const gzipped = gzipSync(generated.packageBytes).length
    // Opening media bytes count toward the 10 MiB generator limit (§6 rule
    // 4): the media files ride in the package alongside the manifest, so
    // the effective package size is the bytes plus the declared media.
    // Text-only today (parse refuses media), so this is 0 until the asset
    // endpoint lands — but the check is live from now, so the endpoint's
    // first media-bearing draft is measured, not missed.
    const onboardingSection = (generated.manifest as unknown as Record<string, unknown>).onboarding as {items?: unknown} | undefined
    const openingMediaBytes = collectOnboardingAssets(onboardingSection?.items).reduce(
      (total, {asset}) => total + (typeof asset.sizeBytes === 'number' ? asset.sizeBytes : 0),
      0,
    )
    if (bytes + openingMediaBytes > FORGE_PACKAGE_LIMIT_BYTES) {
      failures.push(`Package plus opening media is ${bytes + openingMediaBytes} bytes, over the 10 MiB generator limit (Distribution 03 allows ${FORGE_DISTRIBUTION_LIMIT_BYTES})`)
    }
    if (bytes > FORGE_PACKAGE_LIMIT_BYTES) {
      failures.push(`Package is ${bytes} bytes, over the 10 MiB generator limit (Distribution 03 allows ${FORGE_DISTRIBUTION_LIMIT_BYTES})`)
    }
    if (gzipped > FORGE_PACKAGE_LIMIT_BYTES) {
      failures.push(`Compressed package is ${gzipped} bytes, over the 10 MiB generator limit`)
    }
    if (bytes > FORGE_DISTRIBUTION_LIMIT_BYTES) {
      failures.push(`Package is ${bytes} bytes, over the 50 MiB Distribution 03 limit`)
    }
    if (bytes > FORGE_EXPANDED_LIMIT_BYTES) {
      failures.push(`Package is ${bytes} bytes, over the 200 MiB expanded-archive limit`)
    }
    if (generated.frontendBytes.length > FORGE_FRONTEND_CONTRACT_LIMIT_BYTES) {
      failures.push(`Frontend contract is ${generated.frontendBytes.length} bytes, over the 1 MiB limit`)
    }
    for (const collection of input.collections ?? []) {
      const schemaBytes = Buffer.byteLength(canonicalJsonStringify(recordSchemaFor(collection)), 'utf8')
      if (schemaBytes > FORGE_RECORD_SCHEMA_LIMIT_BYTES) {
        failures.push(`Record schema for collection '${collection.id}' is ${schemaBytes} bytes, over the 256 KiB limit`)
      }
    }
    check('size-limits', 'Size limits (10 MiB generator binds; 50 MiB Distribution 03)', failures)
  }

  // 5. Generated-module tests, per draft: manifest parses, declared
  // permissions resolve, package hash is stable across two generations.
  {
    const failures: string[] = []
    const parsed = validateGreenfieldModuleManifest(generated.manifest)
    if (!parsed.valid) failures.push(`Generated manifest does not parse: ${parsed.issues.map(issue => issue.code).join(', ')}`)
    for (const {permission} of input.permissions) {
      if (!isSupportedModulePermission(permission)) failures.push(`Declared permission does not resolve: ${permission}`)
    }
    const again = generateForgeModule(input, {templatePin: generated.templatePin, templateSourceCommit: generated.templateSourceCommit})
    if (again.packageSha256 !== generated.packageSha256) {
      failures.push(`Package hash is not stable across generations (${generated.packageSha256} vs ${again.packageSha256})`)
    }
    if (!SHA256.test(generated.packageSha256)) failures.push('Package SHA-256 is malformed')
    // A draft-declared newsroom group must survive generation unchanged:
    // same editors, same kind/audience/blocks, ids derived from the module
    // id + editorId. The live manifest validator (check 1) already proves
    // the group itself is valid; this proves codegen did not drop or
    // rewrite it.
    for (const editor of input.newsroom ?? []) {
      const emitted = generated.manifest.contributions?.newsroom?.find(candidate => candidate.editorId === editor.editorId)
      if (!emitted) {
        failures.push(`Draft-declared newsroom editor '${editor.editorId}' is missing from the generated manifest`)
        continue
      }
      if (emitted.id !== `${input.moduleId}.newsroom.${editor.editorId}`) {
        failures.push(`Newsroom editor '${editor.editorId}' has id '${emitted.id}', expected '${input.moduleId}.newsroom.${editor.editorId}'`)
      }
      if (emitted.kind !== editor.kind || emitted.audience !== editor.audience) {
        failures.push(`Newsroom editor '${editor.editorId}' kind/audience changed during generation`)
      }
      if (JSON.stringify(emitted.blocks) !== JSON.stringify(editor.blocks)) {
        failures.push(`Newsroom editor '${editor.editorId}' blocks changed during generation`)
      }
    }
    if ((generated.manifest.contributions?.newsroom?.length ?? 0) !== (input.newsroom?.length ?? 0)) {
      failures.push('Generated manifest newsroom group does not match the draft-declared editors')
    }
    // A draft-declared browser extension must survive generation unchanged:
    // same matches/blockRules/css/pageActions/reader, id derived from the
    // module id + extensionId, and the top-level `browser` section must
    // carry the same declaration (it is the canonical runtime source the
    // catalogue projection reads). The live manifest validator (check 1)
    // already proves the section and the group are valid; this proves
    // codegen did not drop or rewrite them.
    for (const extension of input.browserExtensions ?? []) {
      const emitted = generated.manifest.contributions?.browserExtensions?.find(candidate => candidate.extensionId === extension.extensionId)
      if (!emitted) {
        failures.push(`Draft-declared browser extension '${extension.extensionId}' is missing from the generated manifest`)
        continue
      }
      if (emitted.id !== `${input.moduleId}.browser.${extension.extensionId}`) {
        failures.push(`Browser extension '${extension.extensionId}' has id '${emitted.id}', expected '${input.moduleId}.browser.${extension.extensionId}'`)
      }
      if (JSON.stringify(emitted.matches) !== JSON.stringify(extension.matches)) {
        failures.push(`Browser extension '${extension.extensionId}' matches changed during generation`)
      }
      if (JSON.stringify(emitted.blockRules ?? null) !== JSON.stringify(extension.blockRules ?? null)) {
        failures.push(`Browser extension '${extension.extensionId}' blockRules changed during generation`)
      }
      if (emitted.css !== extension.css) {
        failures.push(`Browser extension '${extension.extensionId}' css changed during generation`)
      }
      if (JSON.stringify(emitted.pageActions ?? null) !== JSON.stringify(extension.pageActions ?? null)) {
        failures.push(`Browser extension '${extension.extensionId}' pageActions changed during generation`)
      }
      if (JSON.stringify(emitted.reader ?? null) !== JSON.stringify(extension.reader ?? null)) {
        failures.push(`Browser extension '${extension.extensionId}' reader changed during generation`)
      }
      const browser = generated.manifest.browser
      if (!browser) {
        failures.push(`Generated manifest has no top-level browser section for '${extension.extensionId}'`)
      } else {
        if (JSON.stringify(browser.matches) !== JSON.stringify(extension.matches)) {
          failures.push(`Top-level browser section matches do not match the draft for '${extension.extensionId}'`)
        }
        if (JSON.stringify(browser.blockRules ?? null) !== JSON.stringify(extension.blockRules ?? null)) {
          failures.push(`Top-level browser section blockRules do not match the draft for '${extension.extensionId}'`)
        }
        if (browser.publisherName !== FORGE_PUBLISHER_DISPLAY_NAME) {
          failures.push(`Top-level browser section publisherName must be ${FORGE_PUBLISHER_DISPLAY_NAME}`)
        }
        if (browser.summary !== (extension.description ?? extension.title)) {
          failures.push(`Top-level browser section summary does not match the draft for '${extension.extensionId}'`)
        }
      }
    }
    if ((generated.manifest.contributions?.browserExtensions?.length ?? 0) !== (input.browserExtensions?.length ?? 0)) {
      failures.push('Generated manifest browserExtensions group does not match the draft-declared extensions')
    }
    // A draft-declared effect must survive generation unchanged: same
    // category/spec/preview/surfaces, id derived from the module id +
    // effectId. The live manifest validator (check 1) already proves the
    // group itself is valid; this proves codegen did not drop or rewrite
    // it. The spec is data, so equality is a plain JSON comparison.
    for (const effect of input.effects ?? []) {
      const emitted = generated.manifest.contributions?.effects?.find(candidate => candidate.effectId === effect.effectId)
      if (!emitted) {
        failures.push(`Draft-declared effect '${effect.effectId}' is missing from the generated manifest`)
        continue
      }
      if (emitted.id !== `${input.moduleId}.effect.${effect.effectId}`) {
        failures.push(`Effect '${effect.effectId}' has id '${emitted.id}', expected '${input.moduleId}.effect.${effect.effectId}'`)
      }
      if (emitted.category !== effect.category) {
        failures.push(`Effect '${effect.effectId}' category changed during generation`)
      }
      if (JSON.stringify(emitted.spec) !== JSON.stringify(effect.spec)) {
        failures.push(`Effect '${effect.effectId}' spec changed during generation`)
      }
      if (emitted.previewAssetUrl !== effect.previewAssetUrl) {
        failures.push(`Effect '${effect.effectId}' previewAssetUrl changed during generation`)
      }
      if (JSON.stringify(emitted.surfaces ?? null) !== JSON.stringify(effect.surfaces ?? null)) {
        failures.push(`Effect '${effect.effectId}' surfaces changed during generation`)
      }
    }
    if ((generated.manifest.contributions?.effects?.length ?? 0) !== (input.effects?.length ?? 0)) {
      failures.push('Generated manifest effects group does not match the draft-declared effects')
    }
    // A draft-declared effect must survive generation unchanged: same
    // category/spec/preview/surfaces, id derived from the module id +
    // effectId. The live manifest validator (check 1) already proves the
    // group itself is valid; this proves codegen did not drop or rewrite
    // it. The spec is data, so equality is a plain JSON comparison.
    for (const effect of input.effects ?? []) {
      const emitted = generated.manifest.contributions?.effects?.find(candidate => candidate.effectId === effect.effectId)
      if (!emitted) {
        failures.push(`Draft-declared effect '${effect.effectId}' is missing from the generated manifest`)
        continue
      }
      if (emitted.id !== `${input.moduleId}.effect.${effect.effectId}`) {
        failures.push(`Effect '${effect.effectId}' has id '${emitted.id}', expected '${input.moduleId}.effect.${effect.effectId}'`)
      }
      if (emitted.category !== effect.category) {
        failures.push(`Effect '${effect.effectId}' category changed during generation`)
      }
      if (JSON.stringify(emitted.spec) !== JSON.stringify(effect.spec)) {
        failures.push(`Effect '${effect.effectId}' spec changed during generation`)
      }
      if (emitted.previewAssetUrl !== effect.previewAssetUrl) {
        failures.push(`Effect '${effect.effectId}' previewAssetUrl changed during generation`)
      }
      if (JSON.stringify(emitted.surfaces ?? null) !== JSON.stringify(effect.surfaces ?? null)) {
        failures.push(`Effect '${effect.effectId}' surfaces changed during generation`)
      }
    }
    if ((generated.manifest.contributions?.effects?.length ?? 0) !== (input.effects?.length ?? 0)) {
      failures.push('Generated manifest effects group does not match the draft-declared effects')
    }
    failures.push(...surfaceSurvivalFailures(input.moduleId, input, generated.manifest.contributions as Record<string, unknown> | undefined))
    // A draft-declared opening must survive generation unchanged: the same
    // elements in canonical order, as typed onboarding items with the
    // section versioned 2.1.0. A draft without opening emits no onboarding
    // section at all (today's output, byte-identical).
    const manifestRecord = generated.manifest as unknown as Record<string, unknown>
    const emittedOnboarding = manifestRecord.onboarding as {version?: unknown; items?: unknown} | undefined
    if (input.opening) {
      const expectedItems = openingItemsFromGrouped(input.opening)
      if (emittedOnboarding?.version !== OPENING_SECTION_VERSION) {
        failures.push(`Generated manifest onboarding version must be ${OPENING_SECTION_VERSION}`)
      }
      if (JSON.stringify(emittedOnboarding?.items) !== JSON.stringify(expectedItems)) {
        failures.push('Generated manifest onboarding items do not match the draft-declared opening')
      }
      if (manifestRecord.sectionVersions && (manifestRecord.sectionVersions as Record<string, unknown>).onboarding !== OPENING_SECTION_VERSION) {
        failures.push(`Generated manifest sectionVersions.onboarding must be ${OPENING_SECTION_VERSION}`)
      }
    } else if (emittedOnboarding !== undefined) {
      failures.push('Generated manifest has an onboarding section with no draft-declared opening')
    }
    // Template survival: a non-legacy draft's declared structure must
    // survive generation — per-collection views, form views for declared
    // fields, the dashboard view for declared cards, the document detail
    // view, the intelligence functions, the family sections, and the
    // field-derived record schema on each schema contribution.
    if (!isLegacyModule(input)) {
      const artifact = generated.frontendArtifact as unknown as {views?: Array<{id?: unknown; kind?: unknown; root?: Record<string, unknown>}>}
      const viewIds = new Set((artifact.views ?? []).map(view => String(view.id ?? '')))
      const viewById = new Map((artifact.views ?? []).map(view => [String(view.id ?? ''), view]))
      for (const collection of input.collections ?? []) {
        if (!viewIds.has(`collection-${collection.id}`)) {
          failures.push(`Template survival: collection view 'collection-${collection.id}' is missing from the frontend artifact`)
        }
        if (collection.fields !== undefined && collection.fields.length > 0) {
          if (!viewIds.has(`form-${collection.id}`)) {
            failures.push(`Template survival: form view 'form-${collection.id}' is missing from the frontend artifact`)
          } else {
            const form = viewById.get(`form-${collection.id}`)!
            const root = (form.root ?? {}) as {children?: Array<Record<string, unknown>>}
            const fieldIds = new Set(
              (root.children ?? [])
                .filter(child => child.type === 'field' && typeof child.field === 'object' && child.field !== null)
                .map(child => String((child.field as {id?: unknown}).id ?? '')),
            )
            for (const field of collection.fields) {
              if (!fieldIds.has(field.name)) {
                failures.push(`Template survival: form view 'form-${collection.id}' is missing field '${field.name}'`)
              }
            }
          }
          const schemaContribution = generated.manifest.contributions?.schemas?.find(
            candidate => candidate.collection === collection.id,
          ) as unknown as {schema?: Record<string, unknown>} | undefined
          if (!schemaContribution?.schema) {
            failures.push(`Template survival: schema contribution for collection '${collection.id}' carries no field-derived schema`)
          } else if (JSON.stringify(schemaContribution.schema) !== JSON.stringify(recordSchemaFor(collection))) {
            failures.push(`Template survival: schema contribution for collection '${collection.id}' does not match the draft fields`)
          }
        }
      }
      if (input.dashboard && !viewIds.has('dashboard')) {
        failures.push(`Template survival: dashboard view is missing from the frontend artifact`)
      }
      if (input.template === 'document') {
        for (const collection of input.collections ?? []) {
          if (!viewIds.has(`document-${collection.id}`)) {
            failures.push(`Template survival: document view 'document-${collection.id}' is missing from the frontend artifact`)
          }
        }
      }
      if (input.template === 'intelligence' && input.scoring) {
        const functionIds = new Set((generated.manifest.contributions?.functions ?? []).map(fn => fn.functionId))
        if (!functionIds.has('score-record')) {
          failures.push(`Template survival: intelligence function 'score-record' is missing from the generated manifest`)
        }
        if ((input.scoring as ForgeDraftModuleScoring | undefined)?.suggest && !functionIds.has('suggest-next-step')) {
          failures.push(`Template survival: intelligence function 'suggest-next-step' is missing from the generated manifest`)
        }
      }
      const manifestRecord = generated.manifest as unknown as Record<string, unknown>
      if (input.family) {
        if (JSON.stringify(manifestRecord.family ?? null) !== JSON.stringify(input.family)) {
          failures.push('Template survival: generated manifest family does not match the draft family')
        }
        if (JSON.stringify(manifestRecord.familyBindings ?? null) !== JSON.stringify(familyBindingsFor(input))) {
          failures.push('Template survival: generated manifest familyBindings do not match the draft bindings/grants')
        }
        if (JSON.stringify((generated.productManifest.family as unknown) ?? null) !== JSON.stringify({id: mpsFamilyId(input.family.id), displayName: input.family.displayName, role: input.collections && input.collections.length > 0 ? 'root' : 'member'})) {
          failures.push('Template survival: generated product manifest family does not match the draft family')
        }
        if (JSON.stringify(manifestRecord.navigationRegistry) !== JSON.stringify({version: '2.0.0', items: navigationLinkItems(input)})) {
          failures.push('Template survival: generated manifest navigationRegistry does not match the draft links')
        }
      }
    }
    check('generated-module-tests', 'Generated-module tests (parse, resolve, determinism)', failures)
  }

  // 6. Signature readiness — the hash exists and the statement inputs are
  // well-formed. No signature is created or required at this stage.
  {
    const failures: string[] = []
    if (!SHA256.test(generated.packageSha256)) failures.push('Package SHA-256 is malformed')
    if (!/^[0-9a-f]{40}$/.test(generated.templateSourceCommit)) failures.push('Template source commit is not a 40-character commit')
    if (!SHA256.test(generated.productManifestSha256)) failures.push('Product manifest SHA-256 is malformed')
    if (!SHA256.test(generated.frontendSha256)) failures.push('Frontend artifact SHA-256 is malformed')
    check('signature-readiness', 'Signature readiness (statement inputs well-formed; unsigned)', failures)
  }

  // 7. Monetisation agreement (§2.2): the draft declaration, the generated
  // adapter manifest and the MPS product manifest must carry the same
  // declaration (absent = free). A contribution that earns differently
  // from what it declared cannot proceed: the mismatch is a publish
  // blocker, and the same agreement is re-checked at publish time and at
  // MPS ingest/sync.
  check('monetisation', 'Monetisation declaration agreement (draft = manifest = product manifest)', monetisationAgreementFailures(input, generated))

  // 8. Third-party ad SDKs (§2.2, Phase M3): v1 is house ads only
  // (D-A2). A contribution that references a third-party ad SDK or
  // network fails the review scan.
  check('ads-sdk', 'Third-party ad SDKs (house ads only, v1)', thirdPartyAdSdkFailures(input, generated))
  // 9. Family links — the single-member self checks (design §2.5): the
  // draft's own bindings, links and grants must be internally
  // consistent. Cross-member resolution (target exists, capability
  // granted, grants == bindings exactly, no cycles) needs the whole
  // family set and runs in validateFamilyLinks / validateFamilySet.
  {
    const failures = validateFamilyMemberSelf(familyMemberFromDraft(input))
    check('family-links', 'Family links (self checks)', failures)
  }

  return {passed: checks.every(c => c.passed), checks, packageSha256: generated.packageSha256}
}

/**
 * Third-party ad SDK identifiers (Monetisation Programme §2.2, Phase M3).
 * v1 is house ads only (D-A2): any reference to one of these in the
 * generated module fails the review scan. Tokens are matched as
 * substrings on lowercased text, so package names, hostnames and SDK
 * class prefixes all trip the scan.
 */
const THIRD_PARTY_AD_SDK_TOKENS = [
  'admob',
  'google-mobile-ads',
  'googlesyndication',
  'doubleclick',
  'applovin',
  'unityads',
  'unity-ads',
  'ironsource',
  'chartboost',
  'mopub',
  'vungle',
  'tapjoy',
  'inmobi',
  'audience-network',
  'facebook-audience',
  'amazon-aps',
  'startapp',
  'appodeal',
  'pangle',
  'mintegral',
] as const

/**
 * Pure scan for third-party ad SDK references in a draft + its
 * generated artifacts. Returns the failure strings (empty when the
 * module is clean). The scan reads the generated module (manifest,
 * product manifest, frontend artifact, package.json) plus the
 * draft's permission and function-capability strings — the only
 * places a structured Forge draft can name an SDK. Each token is
 * reported once, at its first location.
 */
export function thirdPartyAdSdkFailures(input: ForgeDraftInput, generated: ForgeGeneratedModule): string[] {
  const haystacks: Array<{where: string; text: string}> = [
    {where: 'manifest', text: JSON.stringify(generated.manifest)},
    {where: 'product manifest', text: JSON.stringify(generated.productManifest)},
    {where: 'frontend artifact', text: JSON.stringify(generated.frontendArtifact)},
    {where: 'package.json', text: JSON.stringify(generated.packageJson)},
    {where: 'draft permissions', text: (input.permissions ?? []).map(entry => entry.permission).join(' ')},
    {where: 'draft function capabilities', text: (input.functions ?? []).flatMap(fn => fn.capabilities ?? []).join(' ')},
  ]
  const failures: string[] = []
  for (const token of THIRD_PARTY_AD_SDK_TOKENS) {
    const hit = haystacks.find(haystack => haystack.text.toLowerCase().includes(token))
    if (hit) {
      failures.push(`Third-party ad SDK reference '${token}' found in ${hit.where} (house ads only in v1)`)
    }
  }
  return failures
}

/**
 * Pure agreement check for a draft + its generated artifacts: the declared
 * monetisation (from the draft) must equal the generated adapter
 * manifest's block and the generated product manifest's block. Returns
 * the failure strings (empty when they agree). ForgeService.publish calls
 * this on the re-derived package before any signature check, so a package
 * whose runtime behaviour contradicts its declaration is refused there
 * too; MPS ingest runs the same comparison against the linked release.
 */
export function monetisationAgreementFailures(input: ForgeDraftInput, generated: ForgeGeneratedModule): string[] {
  const failures: string[] = []
  const declared = input.monetisation ?? null
  const manifestMonetisation = (generated.manifest as unknown as {monetisation?: GreenfieldModuleMonetisation}).monetisation ?? null
  const productMonetisation = (generated.productManifest as {monetisation?: GreenfieldModuleMonetisation}).monetisation ?? null
  const declaredReason = monetisationMismatchReason(declared, manifestMonetisation)
  if (declaredReason) {
    failures.push(`Generated manifest monetisation disagrees with the draft declaration: ${declaredReason} (declared mode ${monetisationModeOf(declared)}, manifest mode ${monetisationModeOf(manifestMonetisation)})`)
  }
  const productReason = monetisationMismatchReason(declared, productMonetisation)
  if (productReason) {
    failures.push(`Product manifest monetisation disagrees with the draft declaration: ${productReason} (declared mode ${monetisationModeOf(declared)}, product mode ${monetisationModeOf(productMonetisation)})`)
  }
  if (!monetisationDeclarationsAgree(manifestMonetisation, productMonetisation)) {
    failures.push(
      `Adapter manifest and product manifest monetisation disagree (manifest mode ${monetisationModeOf(manifestMonetisation)}, product mode ${monetisationModeOf(productMonetisation)})`,
    )
  }
  return failures
}

/**
 * Measured size of one generated contribution (find 172).
 *
 * This is a report, not a new budget. The only limits applied are the
 * ones that already existed: the 10 MiB generator limit for
 * module/panel/plugin/extension/tool, and the 50 MiB compressed game
 * artifact. The frontend-contract and record-schema caps stay in the
 * per-type size checks that already owned them.
 *
 * What changed is what gets measured. `packageBytes` is only the
 * canonical {manifest, product, package} JSON; payload files ride
 * separately, the frontend contract is ingested separately at publish,
 * and opening media are stored uploads. Panels, plugins and extensions
 * had no size check at all and the tool check measured the envelope
 * rather than the contents, so the already-declared generator limit now
 * covers canonical package + frontend contract (when present) + every
 * payload file + resolved opening media for those types too. That is a
 * real tightening, stated plainly; template output is far under it and
 * the universal round-trip suite proves every template still passes.
 *
 * `productManifestBytes` is reported but never added: the product
 * manifest's content is already inside the canonical package, and its
 * standalone bytes are a different formatting of the same document.
 * Games are never double-counted either — the tgz is the shipped,
 * gzipped form and the only thing the 50 MiB limit measures, while its
 * uncompressed members are listed separately so a reviewer can see
 * what is inside it, what a user downloads (canonical package + tgz)
 * and what publish stores (those plus the members). No gzip figure is
 * invented for anything that does not ship gzipped, and no timing
 * numbers: byte counts of deterministic codegen are reproducible,
 * timings are not.
 *
 * No per-type budgets below the hard limits, no delta and no waiver.
 * Budgets just above measured need a measured corpus first; the report
 * stored in validation_json is how that corpus starts. A delta needs a
 * stored comparable report per release, and a waiver needs a schema,
 * an approver, expiry and audit.
 */
export type ForgeMeasuredSizeReport = {
  schema: 'modula.forge-measured-size.1'
  contributionType: ForgeContributionType
  canonicalPackageBytes: number
  /** Null for types with no frontend contract, rather than a fake 0-byte file. */
  frontendContractBytes: number | null
  /** Standalone product-manifest bytes; content already in the canonical package, so not added to any total. */
  productManifestBytes: number
  payloadFiles: Array<{path: string; bytes: number}>
  payloadBytes: number
  openingMedia: {assets: Array<{slot: string; path: string; bytes: number}>; totalBytes: number}
  /** Present only for games, where the artifact and its members must not be summed into one total. */
  game?: {
    artifactPath: string
    artifactBytes: number
    memberBytes: number
    downloadBytes: number
    storedBytes: number
  }
  limit: 'generator' | 'game-artifact'
  limitBytes: number
  measuredBytes: number
  overageBytes: number
}

const FORGE_GAME_ARTIFACT_PATH = 'game/game.tgz'

function measuredSizeCheck(input: ForgeDraftInput, generated: ForgeGeneratedContribution): ForgeValidationCheck {
  const failures: string[] = []
  const payloadFiles = generated.files
    .map(file => ({path: file.path, bytes: file.bytes.length}))
    .sort((a, b) => a.path.localeCompare(b.path))
  const payloadBytes = payloadFiles.reduce((total, file) => total + file.bytes, 0)
  // Opening media are measured from the resolved draft: the service
  // resolves every declaration against the stored uploads before
  // generation (resolveForgeOpeningAssets), filling sizeBytes from the
  // upload itself. An asset that reaches validation without a size was
  // never resolved, so it fails closed by name instead of counting as
  // the 0 bytes the old module-only check would have given it.
  const openingAssets: Array<{slot: string; path: string; bytes: number}> = []
  for (const {asset, path} of collectOpeningAssets(input.opening)) {
    const slot = openingAssetSlot(path)
    if (typeof asset.sizeBytes !== 'number' || !Number.isFinite(asset.sizeBytes) || asset.sizeBytes < 0) {
      failures.push(`Opening media ${asset.path} (${slot}) has no resolved upload size, so its shipped bytes cannot be measured`)
      continue
    }
    openingAssets.push({slot, path: asset.path, bytes: asset.sizeBytes})
  }
  openingAssets.sort((a, b) => a.slot.localeCompare(b.slot))
  const openingMediaBytes = openingAssets.reduce((total, asset) => total + asset.bytes, 0)
  const canonicalPackageBytes = generated.packageBytes.length
  const frontendContractBytes = generated.frontendBytes ? generated.frontendBytes.length : null

  let game: ForgeMeasuredSizeReport['game']
  let limit: ForgeMeasuredSizeReport['limit']
  let limitBytes: number
  let measuredBytes: number
  if (input.contributionType === 'game') {
    const artifact = payloadFiles.find(file => file.path === FORGE_GAME_ARTIFACT_PATH)
    const memberBytes = payloadFiles
      .filter(file => file.path !== FORGE_GAME_ARTIFACT_PATH)
      .reduce((total, file) => total + file.bytes, 0)
    if (!artifact) failures.push(`Game artifact ${FORGE_GAME_ARTIFACT_PATH} is missing, so its shipped bytes cannot be measured`)
    const artifactBytes = artifact?.bytes ?? 0
    game = {
      artifactPath: FORGE_GAME_ARTIFACT_PATH,
      artifactBytes,
      memberBytes,
      downloadBytes: canonicalPackageBytes + artifactBytes,
      storedBytes: canonicalPackageBytes + memberBytes + artifactBytes,
    }
    limit = 'game-artifact'
    limitBytes = FORGE_GAME_ARTIFACT_LIMIT_BYTES
    measuredBytes = artifactBytes
  } else {
    limit = 'generator'
    limitBytes = FORGE_PACKAGE_LIMIT_BYTES
    measuredBytes = canonicalPackageBytes + (frontendContractBytes ?? 0) + payloadBytes + openingMediaBytes
  }
  const overageBytes = Math.max(0, measuredBytes - limitBytes)
  if (overageBytes > 0) {
    // Name what to shrink, largest first. For a game the artifact is
    // the measured thing and its uncompressed members are the
    // attribution; for everything else the contributors are exactly
    // the terms of the measured total.
    const contributors = game
      ? [
          {label: `${game.artifactPath} (compressed artifact)`, bytes: game.artifactBytes},
          ...payloadFiles
            .filter(file => file.path !== FORGE_GAME_ARTIFACT_PATH)
            .map(file => ({label: `${file.path} (uncompressed member)`, bytes: file.bytes})),
        ]
      : [
          {label: 'canonical package', bytes: canonicalPackageBytes},
          ...(frontendContractBytes === null ? [] : [{label: 'frontend contract', bytes: frontendContractBytes}]),
          ...payloadFiles.map(file => ({label: file.path, bytes: file.bytes})),
          ...openingAssets.map(asset => ({label: `${asset.path} (opening media)`, bytes: asset.bytes})),
        ]
    const largest = contributors
      .sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label))
      .slice(0, 3)
      .map(contributor => `${contributor.label} ${contributor.bytes} bytes`)
      .join(', ')
    failures.push(
      game
        ? `Game artifact ${game.artifactPath} is ${measuredBytes} bytes, ${overageBytes} bytes over the 50 MiB game artifact limit (${limitBytes}); largest contributors: ${largest}`
        : `Measured shipped bytes are ${measuredBytes}, ${overageBytes} bytes over the 10 MiB generator limit (${limitBytes}); largest contributors: ${largest}`,
    )
  }

  const report: ForgeMeasuredSizeReport = {
    schema: 'modula.forge-measured-size.1',
    contributionType: input.contributionType,
    canonicalPackageBytes,
    frontendContractBytes,
    productManifestBytes: generated.productManifestBytes.length,
    payloadFiles,
    payloadBytes,
    openingMedia: {assets: openingAssets, totalBytes: openingMediaBytes},
    ...(game ? {game} : {}),
    limit,
    limitBytes,
    measuredBytes,
    overageBytes,
  }
  return {
    id: 'measured-size',
    name: 'Measured shipped size (existing limits over package, payload and media)',
    passed: failures.length === 0,
    failures,
    details: report,
  }
}

/**
 * The dispatcher: one entry point for every contribution type. Modules
 * keep the v5 generator; the other types dispatch to their pure
 * generator + validator. Codegen stays deterministic everywhere: no
 * model, no network, no randomness, no timestamps.
 */
export function generateForgeContribution(
  input: ForgeDraftInput,
  opts: {templatePin?: string; templateSourceCommit?: string; hostSurface?: ForgeHostSurface} = {},
): ForgeGeneratedContribution {
  switch (input.contributionType) {
    case 'module':
      return generateForgeModule(input, opts)
    case 'panel':
      return generateForgePanel(input)
    case 'game':
      return generateForgeGame(input)
    case 'plugin':
      return generateForgePlugin(input)
    case 'extension':
      return generateForgeExtension(input)
    case 'tool':
      return generateForgeTool(input, opts)
  }
}

export function validateGeneratedContribution(
  input: ForgeDraftInput,
  generated: ForgeGeneratedContribution,
  opts: {hostSurface?: ForgeHostSurface; familySet?: ForgeFamilyMember[]} = {},
): ForgeValidationResult {
  const result = ((): ForgeValidationResult => {
    switch (input.contributionType) {
      case 'module':
        return validateGeneratedModule(input, generated as ForgeGeneratedModule)
      case 'panel':
        return validateGeneratedPanel(input, generated)
      case 'game':
        return validateGeneratedGame(input, generated)
      case 'plugin':
        return validateGeneratedPlugin(input, generated)
      case 'extension':
        return validateGeneratedExtension(input, generated)
      case 'tool':
        return validateGeneratedTool(input, generated, opts)
    }
  })()
  // One shared measured-size check for every type, appended here so no
  // per-type validator can forget it. It only reads the generated
  // bytes: no package byte, hash or template pin changes, and the
  // report rides in the existing validation_json as check details.
  const measured = measuredSizeCheck(input, generated)
  return {...result, passed: result.passed && measured.passed, checks: [...result.checks, measured]}
}
