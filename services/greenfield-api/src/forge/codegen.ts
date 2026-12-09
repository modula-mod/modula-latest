/**
 * Forge deterministic codegen (Founder Alpha).
 *
 * A Forge draft is JSON data, never code. Codegen is a pure function of the
 * draft + the pinned template: it emits the registry adapter manifest
 * (Greenfield Module Manifest v2), the MPS 1.0 product manifest, the
 * package.json scaffold, and the canonical package bytes whose SHA-256 is
 * the artifact digest the publisher signs. No model call, no network, no
 * randomness, no timestamps in the output: the same draft + the same
 * template pin always produce byte-identical output.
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
 */
import {createHash} from 'node:crypto'
import {gzipSync} from 'node:zlib'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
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

/** Commit introducing the Standard 2.1.0 template refresh (Builder Programme step 1). */
export const FORGE_TEMPLATE_SOURCE_COMMIT = '09eafbc14f7fda8143e6e38eca01ba3a16f76b24'
/**
 * Template pin. Bump the `vN` prefix whenever the scaffold this file emits
 * changes: a stored draft whose pin differs is stale and must regenerate
 * before it can validate or publish.
 * v3: Forge emits the optional newsroom contribution group and honours a
 * per-draft sourceRepository (Builder Programme step 9, Route A).
 * v4: Forge emits the optional browserExtensions contribution group and the
 * top-level `browser` manifest section (browser extensions framework), and
 * the MPS 1.0 frontend artifact shape (schema / frontendSchemaVersion /
 * mpsVersion / mode / entry / hostRuntime / routes / kinded views /
 * accessibility baseline) so a Forge-published module passes MPS ingest
 * and is installable; Forge publish also runs MPS ingest for the published
 * release.
 * v5: Forge emits the optional opening experience as the typed `onboarding`
 * section (Standard 2.1.0): the eleven opening elements as
 * `onboarding.items[]` in canonical order, with
 * `sectionVersions.onboarding` set to 2.1.0. Opening media assets are
 * resolved at generate time against the uploads the Forge asset endpoint
 * (POST /v1/forge/drafts/:id/assets) stored for the draft
 * (resolveForgeOpeningAssets): a declared asset with no upload, or an
 * upload whose bytes do not match the declaration, fails closed, so a
 * generated package never carries a media reference it cannot fulfil.
 * v6: Forge emits the optional monetisation declaration (Monetisation
 * Programme §2.1, Phase M1) into both the adapter manifest and the MPS
 * 1.0 product manifest, and validation gains the monetisation agreement
 * check (draft declaration = generated manifest = product manifest).
 */
export const FORGE_TEMPLATE_PIN = `v6:${FORGE_TEMPLATE_SOURCE_COMMIT}`

export const FORGE_STANDARD_VERSION = '2.1.0' as const
export const FORGE_PUBLISHER_ID = 'modula'
export const FORGE_PUBLISHER_DISPLAY_NAME = 'Modula'
export const FORGE_PUBLISHER_WEBSITE = 'https://modula.digital'
/**
 * Default source repository for a Forge module. A draft may name its own
 * first-party repo (modula-mod/<name>) via `sourceRepository`; the manifest
 * and the product manifest then carry that repo instead of this default, so
 * the repo link rides correctly for modules that live in their own repo
 * (e.g. modula-mod/modula-newsroom). The release record remains the
 * authority for where a release was cut from.
 */
export const FORGE_SOURCE_REPOSITORY = 'modula-mod/modula-latest'
export const FORGE_MANIFEST_PATH = 'module.manifest.json'
export const FORGE_PRODUCT_STANDARD = '1.0-RC'
export const FORGE_PRODUCT_SCHEMA = 'modula.product.1.0'
export const FORGE_FRONTEND_SCHEMA_VERSION = '1.0.0'

/** Generator limit (binds). Distribution 03 allows 50 MiB; the generator allows 10 MiB. */
export const FORGE_PACKAGE_LIMIT_BYTES = 10 * 1024 * 1024
export const FORGE_DISTRIBUTION_LIMIT_BYTES = 50 * 1024 * 1024
export const FORGE_EXPANDED_LIMIT_BYTES = 200 * 1024 * 1024
export const FORGE_FRONTEND_CONTRACT_LIMIT_BYTES = 1 * 1024 * 1024
export const FORGE_RECORD_SCHEMA_LIMIT_BYTES = 256 * 1024

export type ForgeDraftPermission = {permission: string; reason: string}
export type ForgeDraftCollection = {id: string; title: string}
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

export type ForgeDraftInput = {
  moduleId: string
  version: string
  name: string
  description: string
  permissions: ForgeDraftPermission[]
  collections?: ForgeDraftCollection[]
  functions?: ForgeDraftFunction[]
  /** Optional Newsroom editors: emitted as contributions.newsroom. */
  newsroom?: ForgeDraftNewsroomEditor[]
  /** Optional browser extensions: emitted as contributions.browserExtensions + the top-level `browser` section. */
  browserExtensions?: ForgeDraftBrowserExtension[]
  /** Optional effects (P9 Stage 1): emitted as contributions.effects. Data only — see effects.ts. */
  effects?: ForgeDraftEffect[]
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
  /**
   * Optional product dependencies (module-dependencies DESIGN §2/§6):
   * emitted into the generated manifest's `dependencies` and
   * `dependencyGraph`, and resolved against the published registry by
   * the `dependencies` validation check in ForgeService.validate().
   */
  dependencies?: ForgeDraftDependency[]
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

export type ForgeGeneratedModule = {
  manifest: GreenfieldModuleManifest
  productManifest: Record<string, unknown>
  productManifestBytes: Buffer
  productManifestSha256: string
  frontendArtifact: Record<string, unknown>
  frontendBytes: Buffer
  frontendSha256: string
  packageJson: Record<string, unknown>
  /** Canonical package bytes: {manifest, product, package} with the manifest's integrity fields blanked (see below). */
  packageBytes: Buffer
  packageSha256: string
  templatePin: string
  templateSourceCommit: string
}

export class ForgeCodegenError extends Error {
  readonly forgeCode: string
  constructor(forgeCode: string, message: string) {
    super(message)
    this.name = 'ForgeCodegenError'
    this.forgeCode = forgeCode
  }
}

const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/
const MODULE_ID = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/
const LOCAL_ID = /^[a-z][a-z0-9-]*$/
const SHA256 = /^[0-9a-f]{64}$/
const NEWSROOM_BLOCKS = new Set(['wordmark', 'headline', 'standfirst', 'story', 'summary', 'button'])
const NEWSROOM_PLATFORMS = new Set(['ios', 'android', 'web', 'desktop', 'server'])
const SOURCE_REPOSITORY = /^modula-mod\/[a-z0-9][a-z0-9-]*$/

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function fail(forgeCode: string, message: string): never {
  throw new ForgeCodegenError(forgeCode, message)
}

/**
 * Strict draft parsing. Anything the templates cannot express fails closed
 * as ungeneratable — codegen never guesses a manifest.
 */
export function parseForgeDraftInput(value: unknown): ForgeDraftInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('FORGE_UNGENERATABLE', 'Draft must be a JSON object')
  }
  const draft = value as Record<string, unknown>
  for (const key of Object.keys(draft)) {
    if (!['moduleId', 'version', 'name', 'description', 'permissions', 'collections', 'functions', 'newsroom', 'browserExtensions', 'effects', 'opening', 'monetisation', 'sourceRepository', 'dependencies'].includes(key)) {
      fail('FORGE_UNGENERATABLE', `Unknown draft field: ${key}`)
    }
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
  if (!Array.isArray(draft.permissions)) {
    fail('FORGE_UNGENERATABLE', 'Draft permissions must be an array')
  }
  const permissions: ForgeDraftPermission[] = draft.permissions.map((entry, index) => {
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
  let collections: ForgeDraftCollection[] | undefined
  if (draft.collections !== undefined) {
    if (!Array.isArray(draft.collections)) fail('FORGE_UNGENERATABLE', 'Draft collections must be an array')
    collections = draft.collections.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft collections[${index}] must be an object`)
      }
      const {id, title} = entry as Record<string, unknown>
      if (typeof id !== 'string' || !LOCAL_ID.test(id)) {
        fail('FORGE_UNGENERATABLE', `Draft collections[${index}].id must be a local lowercase identifier`)
      }
      if (typeof title !== 'string' || title.length < 1 || title.length > 120) {
        fail('FORGE_UNGENERATABLE', `Draft collections[${index}].title must be 1..120 characters`)
      }
      return {id, title}
    })
    const seen = new Set<string>()
    for (const {id} of collections) {
      if (seen.has(id)) fail('FORGE_UNGENERATABLE', `Duplicate collection: ${id}`)
      seen.add(id)
    }
  }
  let functions: ForgeDraftFunction[] | undefined
  if (draft.functions !== undefined) {
    if (!Array.isArray(draft.functions)) fail('FORGE_UNGENERATABLE', 'Draft functions must be an array')
    functions = draft.functions.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft functions[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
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
  }
  let newsroom: ForgeDraftNewsroomEditor[] | undefined
  if (draft.newsroom !== undefined) {
    if (!Array.isArray(draft.newsroom)) fail('FORGE_UNGENERATABLE', 'Draft newsroom must be an array')
    newsroom = draft.newsroom.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      // Same field set the manifest validator enforces for a newsroom
      // contribution (NEWSROOM_FIELDS in validation.ts).
      for (const key of Object.keys(record)) {
        if (!['id', 'title', 'description', 'platforms', 'enabledByDefault', 'editorId', 'kind', 'audience', 'blocks'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.editorId !== 'string' || record.editorId.length > 80 || !LOCAL_ID.test(record.editorId)) {
        fail('FORGE_UNGENERATABLE', `Draft newsroom[${index}].editorId must be a lowercase slug (a-z, 0-9, hyphens), at most 80 characters`)
      }
      // The emitted contribution id is derived from moduleId + editorId so
      // ids cannot collide across modules. A draft-supplied id must agree
      // with the derived id; anything else fails closed.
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
  }
  let browserExtensions: ForgeDraftBrowserExtension[] | undefined
  if (draft.browserExtensions !== undefined) {
    if (!Array.isArray(draft.browserExtensions)) fail('FORGE_UNGENERATABLE', 'Draft browserExtensions must be an array')
    // Forge v1 supports a single browser extension per module: the
    // top-level `browser` manifest section is singular, so a draft
    // declaring more than one fails closed at parse time.
    if (draft.browserExtensions.length > 1) {
      fail('FORGE_UNGENERATABLE', 'Forge v1 supports a single browser extension per module; declare additional extensions as separate modules')
    }
    browserExtensions = draft.browserExtensions.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft browserExtensions[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      // Same field set the manifest validator enforces for a browserExtensions
      // contribution (BROWSER_EXTENSION_CONTRIBUTION_FIELDS in browser.ts).
      for (const key of Object.keys(record)) {
        if (!['id', 'title', 'description', 'platforms', 'enabledByDefault', 'extensionId', 'matches', 'blockRules', 'css', 'pageActions', 'reader'].includes(key)) {
          fail('FORGE_UNGENERATABLE', `Draft browserExtensions[${index}] has unknown field: ${key}`)
        }
      }
      if (typeof record.extensionId !== 'string' || record.extensionId.length > 80 || !LOCAL_ID.test(record.extensionId)) {
        fail('FORGE_UNGENERATABLE', `Draft browserExtensions[${index}].extensionId must be a lowercase slug (a-z, 0-9, hyphens), at most 80 characters`)
      }
      // The emitted contribution id is derived from moduleId + extensionId
      // so ids cannot collide across modules. A draft-supplied id must
      // agree with the derived id; anything else fails closed.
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
      // The browser-declaration fields follow the same §3.1 rules the live
      // registry validator enforces (single implementation in browser.ts).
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
  let effects: ForgeDraftEffect[] | undefined
  if (draft.effects !== undefined) {
    if (!Array.isArray(draft.effects)) fail('FORGE_UNGENERATABLE', 'Draft effects must be an array')
    if (draft.effects.length > EFFECT_MAX_EFFECTS_PER_MODULE) {
      fail('FORGE_UNGENERATABLE', `A module declares at most ${EFFECT_MAX_EFFECTS_PER_MODULE} effects; declare additional effects as separate modules`)
    }
    // The effect spec rules live in the shared validator (effects.ts is
    // the single source of truth); the parser is the strict gate, like
    // the browserExtensions entry above. Only the definition fields are
    // kept, so a stored draft re-parses cleanly.
    effects = draft.effects.map((entry, index) => {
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
  }
  let opening: ForgeDraftOpening | undefined
  if (draft.opening !== undefined) {
    // The §6 rules live in opening.ts (single source of truth); the parser
    // is the strict gate, mirroring the browserExtensions entry above.
    const openingIssues: Array<{path: string; code: string; message: string}> = []
    validateOpening(
      draft.opening,
      'opening',
      (path, code, message) => openingIssues.push({path, code, message}),
      {manifestVersion: version, declaredPermissions: permissions.map(({permission}) => permission)},
    )
    if (openingIssues.length > 0) {
      const first = openingIssues[0]!
      fail('FORGE_UNGENERATABLE', `Draft opening ${first.code} at ${first.path}: ${first.message}`)
    }
    // Media declarations are stored unresolved: parse only proves the
    // declaration itself is well-formed (validateOpening above). Whether
    // the bytes exist is a generate-time question - resolveForgeOpeningAssets
    // checks every declared asset against the uploads the asset endpoint
    // stored for the draft, and fails closed when one is missing or does
    // not match the declaration. Codegen never invents media bytes, and
    // never emits a reference the package cannot fulfil.
    opening = draft.opening as ForgeDraftOpening
  }
  let sourceRepository: string | undefined
  if (draft.sourceRepository !== undefined) {
    if (typeof draft.sourceRepository !== 'string' || !SOURCE_REPOSITORY.test(draft.sourceRepository)) {
      fail('FORGE_UNGENERATABLE', 'Draft sourceRepository must be a first-party repo (modula-mod/<name>)')
    }
    sourceRepository = draft.sourceRepository
  }
  // Monetisation declaration (§2.1): the field rules live in the manifest
  // package (single source of truth, shared with the manifest validator
  // and MPS ingest); the parser is the strict gate, mirroring the
  // browserExtensions entry above.
  let monetisation: GreenfieldModuleMonetisation | undefined
  if (draft.monetisation !== undefined) {
    const monetisationIssues: Array<{path: string; code: string; message: string}> = []
    validateGreenfieldModuleMonetisation(draft.monetisation, 'monetisation', (path, code, message) =>
      monetisationIssues.push({path, code, message}),
    )
    if (monetisationIssues.length > 0) {
      const first = monetisationIssues[0]!
      fail('FORGE_UNGENERATABLE', `Draft monetisation ${first.code} at ${first.path}: ${first.message}`)
    }
    monetisation = draft.monetisation as GreenfieldModuleMonetisation
  }
  let dependencies: ForgeDraftDependency[] | undefined
  if (draft.dependencies !== undefined) {
    if (!Array.isArray(draft.dependencies)) fail('FORGE_UNGENERATABLE', 'Draft dependencies must be an array')
    dependencies = draft.dependencies.map((entry, index) => {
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
  }
  return {moduleId, version, name, description, permissions, collections, functions, newsroom, browserExtensions, effects, opening, monetisation, sourceRepository, dependencies}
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
  return {
    type: 'object',
    required: ['id', 'title'],
    properties: {
      id: {type: 'string'},
      title: {type: 'string'},
    },
  }
}

/**
 * Deterministic codegen. Same draft + same template pin -> byte-identical
 * package. The package digest is computed over the manifest with BOTH
 * integrity fields blanked (manifestSha256 + releaseSha256); the stored
 * manifest then records releaseSha256 = package digest and a manifestSha256
 * computed over that final manifest. Anyone can reproduce the package
 * digest from the stored manifest by blanking those two fields first —
 * the same blanking rule the signing digest uses for manifestSha256.
 */
export function generateForgeModule(
  input: ForgeDraftInput,
  opts: {templatePin?: string; templateSourceCommit?: string} = {},
): ForgeGeneratedModule {
  const templatePin = opts.templatePin ?? FORGE_TEMPLATE_PIN
  const templateSourceCommit = opts.templateSourceCommit ?? FORGE_TEMPLATE_SOURCE_COMMIT
  const {moduleId, version, name, description} = input
  const sourceRepository = input.sourceRepository ?? FORGE_SOURCE_REPOSITORY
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
  const frontendArtifact: Record<string, unknown> = {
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
  const frontendBytes = Buffer.from(`${canonicalJsonStringify(frontendArtifact)}\n`, 'utf8')
  const frontendSha256 = sha256Hex(frontendBytes)

  const productManifest: Record<string, unknown> = {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/product.schema.json',
    schema: FORGE_PRODUCT_SCHEMA,
    productStandard: FORGE_PRODUCT_STANDARD,
    identity: {id: moduleId, kind: 'module', version, displayName: {default: name}, slug: moduleId.split('.').at(-1), description},
    publisher: {id: FORGE_PUBLISHER_ID, displayName: FORGE_PUBLISHER_DISPLAY_NAME, website: FORGE_PUBLISHER_WEBSITE},
    source: {provider: 'github', repository: sourceRepository, commit: templateSourceCommit, manifestPath: 'modula.product.json'},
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
    source: {provider: 'github', repository: sourceRepository, commit: templateSourceCommit, manifestPath: FORGE_MANIFEST_PATH, releaseTag, releaseAssetName: `${moduleId}-${version}.tgz`},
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
      ...(collections.length
        ? {
            schemas: collections.map(collection => ({
              id: `${moduleId}.schema.${collection.id}`,
              title: collection.title,
              schemaRef: `${moduleId}.schema.${collection.id}`,
              collection: collection.id,
              defaultVisibility: 'private',
            })),
          }
        : {}),
      ...(input.functions?.length
        ? {
            functions: input.functions.map(fn => ({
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
          }
        : {}),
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
    navigationRegistry: {version: '2.0.0', items: []},
    uiContributions: {version: '2.0.0', items: []},
    eventBus: {version: '2.0.0', items: []},
    extensionProduct: {
      version,
      kind: 'module',
      targets: [],
      extensionPoints: [],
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
    templatePin,
    templateSourceCommit,
  }
}

/** Reproduce the package bytes from a stored manifest (integrity blanked first). */
export function packageBytesForStoredManifest(
  manifest: GreenfieldModuleManifest,
  productManifest: Record<string, unknown>,
  packageJson: Record<string, unknown>,
): Buffer {
  const blanked = {...manifest, integrity: {...manifest.integrity, manifestSha256: '', releaseSha256: ''}}
  return Buffer.from(canonicalJsonStringify({manifest: blanked, product: productManifest, package: packageJson}), 'utf8')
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

/**
 * Validation (§3.3), in order. All must pass before submit-for-review.
 * Pure except for the re-generation determinism check, which re-runs
 * generateForgeModule on the same input.
 */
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
