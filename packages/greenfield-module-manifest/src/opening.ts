/**
 * Module opening experience (Standard 2.1.0 typed onboarding / v1 `opening`).
 *
 * One canonical element model, two serialisations (design:
 * ~/workspace/module-opening-experience/REPORT.md):
 *
 * - v1 manifests carry an optional top-level `opening` object: eleven named
 *   blocks (splash, intro, tutorial, whatsNew, checklist, permissionsPrimer,
 *   firstRunSetup, quickStart, announcement, feedbackPrompt, replay).
 * - Standard 2 manifests carry the same elements as typed
 *   `onboarding.items[]` — one item per element, `{kind, ...block}` — with
 *   the section versioned 2.1.0 (`sectionVersions.onboarding === '2.1.0'`).
 *
 * Hard rules (REPORT §2): the host renders, the module never runs opening
 * code; media lives inside the signed package only (relative path + SHA-256,
 * no remote URLs); the host degrades softly (a missing or invalid element
 * falls back to the generic overlay, never blocks the module); everything is
 * opt-in; user-visible text is en-GB.
 *
 * This module is the single source of truth for the §6 validation rules.
 * The live registry validator (validation.ts) and the Forge draft parser
 * (services/greenfield-api/src/forge/codegen.ts) both delegate here instead
 * of re-implementing them. The JSON Schema
 * (schemas/module-manifest.v1.schema.json, `opening` + `opening*` defs)
 * enforces the shapes; this module enforces what JSON Schema cannot:
 *
 *   1. an asset's extension must match its `kind`
 *      (image -> png|jpg|jpeg|webp; video -> mp4|mov)
 *   2. the asset file must exist in the package at `path`, and its SHA-256
 *      must equal the declared `sha256` (publish time — needs package bytes;
 *      see validateOpeningAssetsAgainstPackage)
 *   3. a declared `sizeBytes` must equal the actual file size (publish time)
 *   4. total opening media bytes <= 12 MiB (declared sizes at manifest time,
 *      actual sizes at publish time)
 *   5. ids are unique within their own list (intro/tutorial steps,
 *      checklist items, quick-start actions, feedback actions, setup fields)
 *   6. `permissionsPrimer` may only name permissions the manifest declares
 *   7. `firstRunSetup` fields of kind `choice` must declare non-empty options
 *   8. `whatsNew.version` must equal the manifest's own version (a
 *      future-dated note is rejected; an earlier released version is a
 *      registry-side check at publish time, where release history exists)
 *   9. `announcement.expiresAt`, when present, must be a valid ISO 8601
 *      date-time in the future
 *  10. Standard 2 only: typed onboarding items require section version
 *      2.1.0 — both `onboarding.version` and `sectionVersions.onboarding`;
 *      2.0.0 is allowed only for untyped legacy items
 *  11. splash video must declare `sizeBytes` <= 10 MiB; images <= 2 MiB
 *
 * Issue codes: OPENING_ASSET_KIND_MISMATCH, OPENING_ASSET_MISSING,
 * OPENING_ASSET_DIGEST_MISMATCH, OPENING_ASSET_SIZE_MISMATCH,
 * OPENING_MEDIA_TOO_LARGE, OPENING_DUPLICATE_ID, OPENING_DUPLICATE_KIND,
 * OPENING_PRIMER_UNKNOWN_PERMISSION, OPENING_SETUP_CHOICE_NO_OPTIONS,
 * OPENING_WHATSNEW_VERSION_MISMATCH, OPENING_ANNOUNCEMENT_EXPIRED,
 * OPENING_SECTION_VERSION_MISMATCH, OPENING_ASSET_TOO_LARGE,
 * UNKNOWN_ONBOARDING_KIND, UNKNOWN_OPENING_BLOCK, plus the structural
 * OPENING_INVALID_* / UNKNOWN_OPENING_FIELD codes.
 */

import {isSemver} from './compatibility.js'

/** The Standard 2 section version for typed onboarding items. */
export const OPENING_SECTION_VERSION = '2.1.0' as const

/** Caps (REPORT §2 + §6). */
export const OPENING_MAX_TOTAL_MEDIA_BYTES = 12 * 1024 * 1024
export const OPENING_MAX_IMAGE_BYTES = 2 * 1024 * 1024
export const OPENING_MAX_VIDEO_BYTES = 10 * 1024 * 1024
export const OPENING_SPLASH_DURATION_MIN_MS = 300
export const OPENING_SPLASH_DURATION_MAX_MS = 5000
export const OPENING_SPLASH_DURATION_DEFAULT_MS = 1200
export const OPENING_MAX_INTRO_STEPS = 8
export const OPENING_MAX_TUTORIAL_STEPS = 12
export const OPENING_MAX_WHATSNEW_ITEMS = 10
export const OPENING_MAX_CHECKLIST_ITEMS = 10
export const OPENING_MAX_PRIMER_PERMISSIONS = 20
export const OPENING_MAX_SETUP_FIELDS = 6
export const OPENING_MAX_SETUP_OPTIONS = 10
export const OPENING_MAX_QUICKSTART_ACTIONS = 6
export const OPENING_MAX_FEEDBACK_ACTIONS = 3
export const OPENING_FEEDBACK_AFTER_OPENS_MIN = 3
export const OPENING_FEEDBACK_AFTER_OPENS_MAX = 50
export const OPENING_FEEDBACK_MAX_PER_VERSION_MAX = 3

export const OPENING_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'] as const
export const OPENING_VIDEO_EXTENSIONS = ['mp4', 'mov'] as const

/** Canonical element order: splash first, replay last. */
export const OPENING_KINDS = [
  'splash',
  'intro',
  'tutorial',
  'whatsNew',
  'checklist',
  'permissionsPrimer',
  'firstRunSetup',
  'quickStart',
  'announcement',
  'feedbackPrompt',
  'replay',
] as const

export type GreenfieldModuleOnboardingItemKind = (typeof OPENING_KINDS)[number]

export type GreenfieldModuleOpeningAsset = {
  /** Relative path inside the signed package (no leading `/`, no `..`). */
  path: string
  sha256: string
  kind?: 'image' | 'video'
  sizeBytes?: number
}

export type GreenfieldModuleOpeningStep = {
  id: string
  title: string
  body?: string
  image?: GreenfieldModuleOpeningAsset
}

export type GreenfieldModuleOpeningTutorialStep = GreenfieldModuleOpeningStep & {
  /** Optional anchor the host highlights (a view id or route). */
  target?: string
}

export type GreenfieldModuleOpeningSplash = {
  media?: GreenfieldModuleOpeningAsset
  background?: string
  title?: string
  tagline?: string
  /** 300..5000 ms; default 1200. */
  durationMs?: number
  dismissible?: boolean
  showOn?: 'every-open' | 'first-open' | 'first-open-per-version'
}

export type GreenfieldModuleOpeningIntro = {
  steps: GreenfieldModuleOpeningStep[]
  skippable?: boolean
  showOn?: 'first-open' | 'first-open-per-version'
  ctaLabel?: string
  skipLabel?: string
}

export type GreenfieldModuleOpeningTutorial = {
  steps: GreenfieldModuleOpeningTutorialStep[]
  trigger?: 'after-intro' | 'first-open' | 'on-demand'
  skippable?: boolean
  ctaLabel?: string
}

export type GreenfieldModuleOpeningWhatsNew = {
  version: string
  title: string
  body?: string
  items?: string[]
}

export type GreenfieldModuleOpeningChecklistAction = {
  route: string
  label?: string
}

export type GreenfieldModuleOpeningChecklistItem = {
  id: string
  title: string
  body?: string
  action?: GreenfieldModuleOpeningChecklistAction
}

export type GreenfieldModuleOpeningChecklist = {
  title?: string
  items: GreenfieldModuleOpeningChecklistItem[]
  showUntilComplete?: boolean
}

export type GreenfieldModuleOpeningPermissionsPrimer = {
  permissions: Array<{permission: string; title: string; body: string}>
  showBefore?: 'first-open' | 'every-open-until-granted'
}

export type GreenfieldModuleOpeningFirstRunSetupField = {
  id: string
  label: string
  kind: 'text' | 'choice' | 'toggle'
  placeholder?: string
  options?: string[]
  default?: string
  required?: boolean
}

export type GreenfieldModuleOpeningFirstRunSetup = {
  fields: GreenfieldModuleOpeningFirstRunSetupField[]
  submitLabel?: string
  showOn?: 'first-open'
}

export type GreenfieldModuleOpeningQuickStartAction = {
  id: string
  title: string
  route: string
  image?: GreenfieldModuleOpeningAsset
}

export type GreenfieldModuleOpeningQuickStart = {
  title?: string
  actions: GreenfieldModuleOpeningQuickStartAction[]
  showOn?: 'after-intro' | 'first-open' | 'every-open'
}

export type GreenfieldModuleOpeningAnnouncement = {
  title: string
  body: string
  version?: string
  expiresAt?: string
  dismissible?: boolean
}

export type GreenfieldModuleOpeningFeedbackPromptAction = {
  id: string
  label: string
  kind: 'rate' | 'share' | 'feedback' | 'dismiss'
}

export type GreenfieldModuleOpeningFeedbackPrompt = {
  afterOpens: number
  title: string
  body?: string
  actions?: GreenfieldModuleOpeningFeedbackPromptAction[]
  maxPerVersion?: number
}

export type GreenfieldModuleOpeningReplay = {
  fromSettings?: boolean
  fromModuleMenu?: boolean
}

/** The v1 grouped serialisation: eleven optional named blocks. */
export type GreenfieldModuleOpening = {
  splash?: GreenfieldModuleOpeningSplash
  intro?: GreenfieldModuleOpeningIntro
  tutorial?: GreenfieldModuleOpeningTutorial
  whatsNew?: GreenfieldModuleOpeningWhatsNew
  checklist?: GreenfieldModuleOpeningChecklist
  permissionsPrimer?: GreenfieldModuleOpeningPermissionsPrimer
  firstRunSetup?: GreenfieldModuleOpeningFirstRunSetup
  quickStart?: GreenfieldModuleOpeningQuickStart
  announcement?: GreenfieldModuleOpeningAnnouncement
  feedbackPrompt?: GreenfieldModuleOpeningFeedbackPrompt
  replay?: GreenfieldModuleOpeningReplay
}

/** The Standard 2 typed serialisation: one item per element. */
export type GreenfieldModuleOnboardingItem =
  | ({kind: 'splash'} & GreenfieldModuleOpeningSplash)
  | ({kind: 'intro'} & GreenfieldModuleOpeningIntro)
  | ({kind: 'tutorial'} & GreenfieldModuleOpeningTutorial)
  | ({kind: 'whatsNew'} & GreenfieldModuleOpeningWhatsNew)
  | ({kind: 'checklist'} & GreenfieldModuleOpeningChecklist)
  | ({kind: 'permissionsPrimer'} & GreenfieldModuleOpeningPermissionsPrimer)
  | ({kind: 'firstRunSetup'} & GreenfieldModuleOpeningFirstRunSetup)
  | ({kind: 'quickStart'} & GreenfieldModuleOpeningQuickStart)
  | ({kind: 'announcement'} & GreenfieldModuleOpeningAnnouncement)
  | ({kind: 'feedbackPrompt'} & GreenfieldModuleOpeningFeedbackPrompt)
  | ({kind: 'replay'} & GreenfieldModuleOpeningReplay)

export type GreenfieldModuleOnboardingSection = {
  version: string
  items?: GreenfieldModuleOnboardingItem[]
  metadata?: Record<string, unknown>
}

const SHA256_PATTERN = /^[0-9a-fA-F]{64}$/
const ASSET_PATH_PATTERN = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._\-/]+$/
const SLUG_PATTERN = /^[a-z][a-z0-9-]*$/
const HEX_COLOUR_PATTERN = /^#[0-9a-fA-F]{6}$/
const ISO_DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

type AddIssue = (path: string, code: string, message: string) => void

export type OpeningValidationOptions = {
  /** The manifest's own version (rule 8: whatsNew.version must equal it). */
  manifestVersion?: string
  /** Permissions the manifest declares (rule 6: primer may only name these). */
  declaredPermissions?: string[]
  /** `sectionVersions.onboarding` (rule 10: must be 2.1.0 for typed items). */
  sectionVersion?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function checkUnknownFields(value: Record<string, unknown>, allowed: readonly string[], path: string, add: AddIssue): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      add(`${path}.${key}`, 'UNKNOWN_OPENING_FIELD', `Unknown opening field ${key}`)
    }
  }
}

function checkBoundedString(value: unknown, path: string, min: number, max: number, add: AddIssue, code = 'OPENING_INVALID_STRING'): void {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    add(path, code, `Opening string must be ${min}..${max} characters`)
  }
}

function checkOptionalBoundedString(value: unknown, path: string, min: number, max: number, add: AddIssue): void {
  if (value !== undefined) checkBoundedString(value, path, min, max, add)
}

function checkOptionalBoolean(value: unknown, path: string, add: AddIssue): void {
  if (value !== undefined && typeof value !== 'boolean') {
    add(path, 'OPENING_INVALID_BOOLEAN', 'Opening flag must be a boolean')
  }
}

function checkId(value: unknown, path: string, add: AddIssue): void {
  if (typeof value !== 'string' || value.length > 80 || !SLUG_PATTERN.test(value)) {
    add(path, 'OPENING_INVALID_ID', 'Opening id must be a lowercase slug (a-z, 0-9, hyphens), at most 80 characters')
  }
}

function checkDuplicateIds(ids: Array<{id: unknown; path: string}>, add: AddIssue): void {
  const seen = new Set<string>()
  for (const {id, path} of ids) {
    if (typeof id !== 'string') continue
    if (seen.has(id)) {
      add(path, 'OPENING_DUPLICATE_ID', `Duplicate opening id ${id} within its list`)
    }
    seen.add(id)
  }
}

function assetExtension(path: string): string {
  const dot = path.lastIndexOf('.')
  return dot === -1 ? '' : path.slice(dot + 1).toLowerCase()
}

/**
 * Rules 1 + 11 for one media asset. `path` is the JSON path of the asset
 * (for example `$.opening.splash.media`).
 */
export function validateOpeningAsset(value: unknown, path: string, add: AddIssue): void {
  if (value === undefined) return
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_ASSET', 'Opening media asset must be an object')
    return
  }
  checkUnknownFields(value, ['path', 'sha256', 'kind', 'sizeBytes'], path, add)
  if (typeof value.path !== 'string' || value.path.length < 1 || value.path.length > 240 || !ASSET_PATH_PATTERN.test(value.path)) {
    add(`${path}.path`, 'OPENING_INVALID_ASSET_PATH', 'Opening asset path must be a relative package path (no leading /, no ..), at most 240 characters')
  }
  if (typeof value.sha256 !== 'string' || !SHA256_PATTERN.test(value.sha256)) {
    add(`${path}.sha256`, 'OPENING_INVALID_ASSET_DIGEST', 'Opening asset sha256 must be 64 hexadecimal characters')
  }
  const kind = value.kind
  if (kind !== undefined && kind !== 'image' && kind !== 'video') {
    add(`${path}.kind`, 'OPENING_INVALID_ASSET_KIND', 'Opening asset kind must be image or video')
  }
  if (value.sizeBytes !== undefined && (typeof value.sizeBytes !== 'number' || !Number.isInteger(value.sizeBytes) || value.sizeBytes < 1 || value.sizeBytes > 10 * 1024 * 1024)) {
    add(`${path}.sizeBytes`, 'OPENING_INVALID_ASSET_SIZE', 'Opening asset sizeBytes must be an integer of 1..10485760')
  }
  // Rule 1: the file extension must match the declared kind. With no kind
  // declared the extension still has to be a known media extension, so the
  // host can tell image from video without guessing.
  if (typeof value.path === 'string') {
    const extension = assetExtension(value.path)
    const isImage = (OPENING_IMAGE_EXTENSIONS as readonly string[]).includes(extension)
    const isVideo = (OPENING_VIDEO_EXTENSIONS as readonly string[]).includes(extension)
    if (kind === 'image' && !isImage) {
      add(`${path}.kind`, 'OPENING_ASSET_KIND_MISMATCH', `Image asset path must end in ${OPENING_IMAGE_EXTENSIONS.join(', ')}`)
    } else if (kind === 'video' && !isVideo) {
      add(`${path}.kind`, 'OPENING_ASSET_KIND_MISMATCH', `Video asset path must end in ${OPENING_VIDEO_EXTENSIONS.join(', ')}`)
    } else if (kind === undefined && !isImage && !isVideo) {
      add(`${path}.path`, 'OPENING_ASSET_KIND_MISMATCH', `Opening asset path must end in a known media extension (${[...OPENING_IMAGE_EXTENSIONS, ...OPENING_VIDEO_EXTENSIONS].join(', ')})`)
    }
    // Rule 11: splash video must declare sizeBytes <= 10 MiB; images <= 2 MiB.
    // The caller passes the asset with its block context; this check runs
    // for every asset and uses the declared (or inferred) kind.
    const effectiveKind = kind ?? (isVideo ? 'video' : isImage ? 'image' : undefined)
    if (effectiveKind === 'video') {
      if (value.sizeBytes === undefined) {
        add(`${path}.sizeBytes`, 'OPENING_ASSET_TOO_LARGE', 'Opening video asset must declare sizeBytes (video is capped at 10 MiB)')
      } else if (typeof value.sizeBytes === 'number' && value.sizeBytes > OPENING_MAX_VIDEO_BYTES) {
        add(`${path}.sizeBytes`, 'OPENING_ASSET_TOO_LARGE', `Opening video asset must be at most ${OPENING_MAX_VIDEO_BYTES} bytes`)
      }
    } else if (effectiveKind === 'image' && typeof value.sizeBytes === 'number' && value.sizeBytes > OPENING_MAX_IMAGE_BYTES) {
      add(`${path}.sizeBytes`, 'OPENING_ASSET_TOO_LARGE', `Opening image asset must be at most ${OPENING_MAX_IMAGE_BYTES} bytes`)
    }
  }
}

function validateOpeningStep(value: unknown, path: string, add: AddIssue, tutorial: boolean): void {
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_STEP', 'Opening step must be an object')
    return
  }
  checkUnknownFields(value, tutorial ? ['id', 'title', 'body', 'image', 'target'] : ['id', 'title', 'body', 'image'], path, add)
  checkId(value.id, `${path}.id`, add)
  checkBoundedString(value.title, `${path}.title`, 1, 80, add)
  checkOptionalBoundedString(value.body, `${path}.body`, 1, 400, add)
  validateOpeningAsset(value.image, `${path}.image`, add)
  if (tutorial) checkOptionalBoundedString(value.target, `${path}.target`, 1, 160, add)
}

function validateSplash(value: unknown, path: string, add: AddIssue): void {
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_SPLASH', 'Opening splash must be an object')
    return
  }
  checkUnknownFields(value, ['media', 'background', 'title', 'tagline', 'durationMs', 'dismissible', 'showOn'], path, add)
  validateOpeningAsset(value.media, `${path}.media`, add)
  if (value.background !== undefined && (typeof value.background !== 'string' || !HEX_COLOUR_PATTERN.test(value.background))) {
    add(`${path}.background`, 'OPENING_INVALID_COLOUR', 'Opening splash background must be a #rrggbb hex colour')
  }
  checkOptionalBoundedString(value.title, `${path}.title`, 1, 80, add)
  checkOptionalBoundedString(value.tagline, `${path}.tagline`, 1, 160, add)
  if (value.durationMs !== undefined && (typeof value.durationMs !== 'number' || !Number.isInteger(value.durationMs) || value.durationMs < OPENING_SPLASH_DURATION_MIN_MS || value.durationMs > OPENING_SPLASH_DURATION_MAX_MS)) {
    add(`${path}.durationMs`, 'OPENING_INVALID_DURATION', `Opening splash durationMs must be ${OPENING_SPLASH_DURATION_MIN_MS}..${OPENING_SPLASH_DURATION_MAX_MS}`)
  }
  checkOptionalBoolean(value.dismissible, `${path}.dismissible`, add)
  if (value.showOn !== undefined && !['every-open', 'first-open', 'first-open-per-version'].includes(value.showOn as string)) {
    add(`${path}.showOn`, 'OPENING_INVALID_SHOW_ON', 'Opening splash showOn must be every-open, first-open or first-open-per-version')
  }
}

function validateIntro(value: unknown, path: string, add: AddIssue): void {
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_INTRO', 'Opening intro must be an object')
    return
  }
  checkUnknownFields(value, ['steps', 'skippable', 'showOn', 'ctaLabel', 'skipLabel'], path, add)
  if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > OPENING_MAX_INTRO_STEPS) {
    add(`${path}.steps`, 'OPENING_INVALID_STEPS', `Opening intro steps must be 1..${OPENING_MAX_INTRO_STEPS} steps`)
  } else {
    value.steps.forEach((step, index) => validateOpeningStep(step, `${path}.steps[${index}]`, add, false))
    checkDuplicateIds(value.steps.map((step: unknown, index: number) => ({id: (step as Record<string, unknown>)?.id, path: `${path}.steps[${index}].id`})), add)
  }
  checkOptionalBoolean(value.skippable, `${path}.skippable`, add)
  if (value.showOn !== undefined && !['first-open', 'first-open-per-version'].includes(value.showOn as string)) {
    add(`${path}.showOn`, 'OPENING_INVALID_SHOW_ON', 'Opening intro showOn must be first-open or first-open-per-version')
  }
  checkOptionalBoundedString(value.ctaLabel, `${path}.ctaLabel`, 1, 40, add)
  checkOptionalBoundedString(value.skipLabel, `${path}.skipLabel`, 1, 40, add)
}

function validateTutorial(value: unknown, path: string, add: AddIssue): void {
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_TUTORIAL', 'Opening tutorial must be an object')
    return
  }
  checkUnknownFields(value, ['steps', 'trigger', 'skippable', 'ctaLabel'], path, add)
  if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > OPENING_MAX_TUTORIAL_STEPS) {
    add(`${path}.steps`, 'OPENING_INVALID_STEPS', `Opening tutorial steps must be 1..${OPENING_MAX_TUTORIAL_STEPS} steps`)
  } else {
    value.steps.forEach((step, index) => validateOpeningStep(step, `${path}.steps[${index}]`, add, true))
    checkDuplicateIds(value.steps.map((step: unknown, index: number) => ({id: (step as Record<string, unknown>)?.id, path: `${path}.steps[${index}].id`})), add)
  }
  if (value.trigger !== undefined && !['after-intro', 'first-open', 'on-demand'].includes(value.trigger as string)) {
    add(`${path}.trigger`, 'OPENING_INVALID_TRIGGER', 'Opening tutorial trigger must be after-intro, first-open or on-demand')
  }
  checkOptionalBoolean(value.skippable, `${path}.skippable`, add)
  checkOptionalBoundedString(value.ctaLabel, `${path}.ctaLabel`, 1, 40, add)
}

function validateWhatsNew(value: unknown, path: string, add: AddIssue, options: OpeningValidationOptions): void {
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_WHATS_NEW', 'Opening whatsNew must be an object')
    return
  }
  checkUnknownFields(value, ['version', 'title', 'body', 'items'], path, add)
  if (typeof value.version !== 'string' || !isSemver(value.version)) {
    add(`${path}.version`, 'OPENING_INVALID_SEMVER', 'Opening whatsNew version must be semantic')
  } else if (options.manifestVersion !== undefined && isSemver(options.manifestVersion) && value.version !== options.manifestVersion) {
    // Rule 8: the note ships in this release, so it names this release.
    add(`${path}.version`, 'OPENING_WHATSNEW_VERSION_MISMATCH', `Opening whatsNew version must equal the manifest version ${options.manifestVersion}`)
  }
  checkBoundedString(value.title, `${path}.title`, 1, 80, add)
  checkOptionalBoundedString(value.body, `${path}.body`, 1, 400, add)
  if (value.items !== undefined) {
    if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > OPENING_MAX_WHATSNEW_ITEMS) {
      add(`${path}.items`, 'OPENING_INVALID_WHATS_NEW_ITEMS', `Opening whatsNew items must be 1..${OPENING_MAX_WHATSNEW_ITEMS} items`)
    } else {
      value.items.forEach((item, index) => checkBoundedString(item, `${path}.items[${index}]`, 1, 200, add))
    }
  }
  if (value.body === undefined && value.items === undefined) {
    add(path, 'OPENING_INVALID_WHATS_NEW', 'Opening whatsNew needs a body or items')
  }
}

function validateChecklist(value: unknown, path: string, add: AddIssue): void {
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_CHECKLIST', 'Opening checklist must be an object')
    return
  }
  checkUnknownFields(value, ['title', 'items', 'showUntilComplete'], path, add)
  checkOptionalBoundedString(value.title, `${path}.title`, 1, 80, add)
  if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > OPENING_MAX_CHECKLIST_ITEMS) {
    add(`${path}.items`, 'OPENING_INVALID_CHECKLIST_ITEMS', `Opening checklist items must be 1..${OPENING_MAX_CHECKLIST_ITEMS} items`)
  } else {
    value.items.forEach((item, index) => {
      const itemPath = `${path}.items[${index}]`
      if (!isPlainObject(item)) {
        add(itemPath, 'OPENING_INVALID_CHECKLIST_ITEM', 'Opening checklist item must be an object')
        return
      }
      checkUnknownFields(item, ['id', 'title', 'body', 'action'], itemPath, add)
      checkId(item.id, `${itemPath}.id`, add)
      checkBoundedString(item.title, `${itemPath}.title`, 1, 80, add)
      checkOptionalBoundedString(item.body, `${itemPath}.body`, 1, 200, add)
      if (item.action !== undefined) {
        if (!isPlainObject(item.action)) {
          add(`${itemPath}.action`, 'OPENING_INVALID_CHECKLIST_ACTION', 'Opening checklist action must be an object')
        } else {
          checkUnknownFields(item.action, ['route', 'label'], `${itemPath}.action`, add)
          checkBoundedString(item.action.route, `${itemPath}.action.route`, 1, 240, add)
          checkOptionalBoundedString(item.action.label, `${itemPath}.action.label`, 1, 40, add)
        }
      }
    })
    checkDuplicateIds(value.items.map((item: unknown, index: number) => ({id: (item as Record<string, unknown>)?.id, path: `${path}.items[${index}].id`})), add)
  }
  checkOptionalBoolean(value.showUntilComplete, `${path}.showUntilComplete`, add)
}

function validatePermissionsPrimer(value: unknown, path: string, add: AddIssue, options: OpeningValidationOptions): void {
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_PRIMER', 'Opening permissionsPrimer must be an object')
    return
  }
  checkUnknownFields(value, ['permissions', 'showBefore'], path, add)
  if (!Array.isArray(value.permissions) || value.permissions.length < 1 || value.permissions.length > OPENING_MAX_PRIMER_PERMISSIONS) {
    add(`${path}.permissions`, 'OPENING_INVALID_PRIMER_PERMISSIONS', `Opening permissionsPrimer permissions must be 1..${OPENING_MAX_PRIMER_PERMISSIONS} entries`)
  } else {
    value.permissions.forEach((entry, index) => {
      const entryPath = `${path}.permissions[${index}]`
      if (!isPlainObject(entry)) {
        add(entryPath, 'OPENING_INVALID_PRIMER_PERMISSION', 'Opening primer permission must be an object')
        return
      }
      checkUnknownFields(entry, ['permission', 'title', 'body'], entryPath, add)
      checkBoundedString(entry.permission, `${entryPath}.permission`, 1, 240, add)
      checkBoundedString(entry.title, `${entryPath}.title`, 1, 80, add)
      checkBoundedString(entry.body, `${entryPath}.body`, 1, 200, add)
      // Rule 6: the primer may only explain permissions the module declares.
      if (typeof entry.permission === 'string' && options.declaredPermissions !== undefined && !options.declaredPermissions.includes(entry.permission)) {
        add(`${entryPath}.permission`, 'OPENING_PRIMER_UNKNOWN_PERMISSION', `Opening primer names permission ${entry.permission}, which the manifest does not declare`)
      }
    })
  }
  if (value.showBefore !== undefined && !['first-open', 'every-open-until-granted'].includes(value.showBefore as string)) {
    add(`${path}.showBefore`, 'OPENING_INVALID_SHOW_BEFORE', 'Opening permissionsPrimer showBefore must be first-open or every-open-until-granted')
  }
}

function validateFirstRunSetup(value: unknown, path: string, add: AddIssue): void {
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_SETUP', 'Opening firstRunSetup must be an object')
    return
  }
  checkUnknownFields(value, ['fields', 'submitLabel', 'showOn'], path, add)
  if (!Array.isArray(value.fields) || value.fields.length < 1 || value.fields.length > OPENING_MAX_SETUP_FIELDS) {
    add(`${path}.fields`, 'OPENING_INVALID_SETUP_FIELDS', `Opening firstRunSetup fields must be 1..${OPENING_MAX_SETUP_FIELDS} fields`)
  } else {
    value.fields.forEach((field, index) => {
      const fieldPath = `${path}.fields[${index}]`
      if (!isPlainObject(field)) {
        add(fieldPath, 'OPENING_INVALID_SETUP_FIELD', 'Opening setup field must be an object')
        return
      }
      checkUnknownFields(field, ['id', 'label', 'kind', 'placeholder', 'options', 'default', 'required'], fieldPath, add)
      checkId(field.id, `${fieldPath}.id`, add)
      checkBoundedString(field.label, `${fieldPath}.label`, 1, 80, add)
      if (field.kind !== 'text' && field.kind !== 'choice' && field.kind !== 'toggle') {
        add(`${fieldPath}.kind`, 'OPENING_INVALID_SETUP_KIND', 'Opening setup field kind must be text, choice or toggle')
      }
      checkOptionalBoundedString(field.placeholder, `${fieldPath}.placeholder`, 1, 80, add)
      if (field.options !== undefined) {
        if (!Array.isArray(field.options) || field.options.length < 1 || field.options.length > OPENING_MAX_SETUP_OPTIONS) {
          add(`${fieldPath}.options`, 'OPENING_INVALID_SETUP_OPTIONS', `Opening setup options must be 1..${OPENING_MAX_SETUP_OPTIONS} options`)
        } else {
          field.options.forEach((option, optionIndex) => checkBoundedString(option, `${fieldPath}.options[${optionIndex}]`, 1, 80, add))
        }
      }
      // Rule 7: a choice field with no options cannot be answered.
      if (field.kind === 'choice' && (!Array.isArray(field.options) || field.options.length < 1)) {
        add(`${fieldPath}.options`, 'OPENING_SETUP_CHOICE_NO_OPTIONS', 'Opening setup choice field must declare non-empty options')
      }
      checkOptionalBoundedString(field.default, `${fieldPath}.default`, 1, 200, add)
      checkOptionalBoolean(field.required, `${fieldPath}.required`, add)
    })
    checkDuplicateIds(value.fields.map((field: unknown, index: number) => ({id: (field as Record<string, unknown>)?.id, path: `${path}.fields[${index}].id`})), add)
  }
  checkOptionalBoundedString(value.submitLabel, `${path}.submitLabel`, 1, 40, add)
  if (value.showOn !== undefined && value.showOn !== 'first-open') {
    add(`${path}.showOn`, 'OPENING_INVALID_SHOW_ON', 'Opening firstRunSetup showOn must be first-open')
  }
}

function validateQuickStart(value: unknown, path: string, add: AddIssue): void {
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_QUICK_START', 'Opening quickStart must be an object')
    return
  }
  checkUnknownFields(value, ['title', 'actions', 'showOn'], path, add)
  checkOptionalBoundedString(value.title, `${path}.title`, 1, 80, add)
  if (!Array.isArray(value.actions) || value.actions.length < 1 || value.actions.length > OPENING_MAX_QUICKSTART_ACTIONS) {
    add(`${path}.actions`, 'OPENING_INVALID_QUICK_START_ACTIONS', `Opening quickStart actions must be 1..${OPENING_MAX_QUICKSTART_ACTIONS} actions`)
  } else {
    value.actions.forEach((action, index) => {
      const actionPath = `${path}.actions[${index}]`
      if (!isPlainObject(action)) {
        add(actionPath, 'OPENING_INVALID_QUICK_START_ACTION', 'Opening quick-start action must be an object')
        return
      }
      checkUnknownFields(action, ['id', 'title', 'route', 'image'], actionPath, add)
      checkId(action.id, `${actionPath}.id`, add)
      checkBoundedString(action.title, `${actionPath}.title`, 1, 40, add)
      checkBoundedString(action.route, `${actionPath}.route`, 1, 240, add)
      validateOpeningAsset(action.image, `${actionPath}.image`, add)
    })
    checkDuplicateIds(value.actions.map((action: unknown, index: number) => ({id: (action as Record<string, unknown>)?.id, path: `${path}.actions[${index}].id`})), add)
  }
  if (value.showOn !== undefined && !['after-intro', 'first-open', 'every-open'].includes(value.showOn as string)) {
    add(`${path}.showOn`, 'OPENING_INVALID_SHOW_ON', 'Opening quickStart showOn must be after-intro, first-open or every-open')
  }
}

function validateAnnouncement(value: unknown, path: string, add: AddIssue): void {
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_ANNOUNCEMENT', 'Opening announcement must be an object')
    return
  }
  checkUnknownFields(value, ['title', 'body', 'version', 'expiresAt', 'dismissible'], path, add)
  checkBoundedString(value.title, `${path}.title`, 1, 80, add)
  checkBoundedString(value.body, `${path}.body`, 1, 400, add)
  if (value.version !== undefined && (typeof value.version !== 'string' || !isSemver(value.version))) {
    add(`${path}.version`, 'OPENING_INVALID_SEMVER', 'Opening announcement version must be semantic')
  }
  if (value.expiresAt !== undefined) {
    // Rule 9: a valid ISO 8601 date-time, in the future at validation time.
    if (typeof value.expiresAt !== 'string' || !ISO_DATE_TIME_PATTERN.test(value.expiresAt) || !Number.isFinite(Date.parse(value.expiresAt))) {
      add(`${path}.expiresAt`, 'OPENING_ANNOUNCEMENT_EXPIRED', 'Opening announcement expiresAt must be a valid ISO 8601 date-time')
    } else if (Date.parse(value.expiresAt) <= Date.now()) {
      add(`${path}.expiresAt`, 'OPENING_ANNOUNCEMENT_EXPIRED', 'Opening announcement expiresAt must be in the future')
    }
  }
  checkOptionalBoolean(value.dismissible, `${path}.dismissible`, add)
}

function validateFeedbackPrompt(value: unknown, path: string, add: AddIssue): void {
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_FEEDBACK', 'Opening feedbackPrompt must be an object')
    return
  }
  checkUnknownFields(value, ['afterOpens', 'title', 'body', 'actions', 'maxPerVersion'], path, add)
  if (typeof value.afterOpens !== 'number' || !Number.isInteger(value.afterOpens) || value.afterOpens < OPENING_FEEDBACK_AFTER_OPENS_MIN || value.afterOpens > OPENING_FEEDBACK_AFTER_OPENS_MAX) {
    add(`${path}.afterOpens`, 'OPENING_INVALID_AFTER_OPENS', `Opening feedbackPrompt afterOpens must be ${OPENING_FEEDBACK_AFTER_OPENS_MIN}..${OPENING_FEEDBACK_AFTER_OPENS_MAX}`)
  }
  checkBoundedString(value.title, `${path}.title`, 1, 80, add)
  checkOptionalBoundedString(value.body, `${path}.body`, 1, 200, add)
  if (value.actions !== undefined) {
    if (!Array.isArray(value.actions) || value.actions.length < 1 || value.actions.length > OPENING_MAX_FEEDBACK_ACTIONS) {
      add(`${path}.actions`, 'OPENING_INVALID_FEEDBACK_ACTIONS', `Opening feedbackPrompt actions must be 1..${OPENING_MAX_FEEDBACK_ACTIONS} actions`)
    } else {
      value.actions.forEach((action, index) => {
        const actionPath = `${path}.actions[${index}]`
        if (!isPlainObject(action)) {
          add(actionPath, 'OPENING_INVALID_FEEDBACK_ACTION', 'Opening feedback action must be an object')
          return
        }
        checkUnknownFields(action, ['id', 'label', 'kind'], actionPath, add)
        checkId(action.id, `${actionPath}.id`, add)
        checkBoundedString(action.label, `${actionPath}.label`, 1, 40, add)
        if (action.kind !== 'rate' && action.kind !== 'share' && action.kind !== 'feedback' && action.kind !== 'dismiss') {
          add(`${actionPath}.kind`, 'OPENING_INVALID_FEEDBACK_KIND', 'Opening feedback action kind must be rate, share, feedback or dismiss')
        }
      })
      checkDuplicateIds(value.actions.map((action: unknown, index: number) => ({id: (action as Record<string, unknown>)?.id, path: `${path}.actions[${index}].id`})), add)
    }
  }
  if (value.maxPerVersion !== undefined && (typeof value.maxPerVersion !== 'number' || !Number.isInteger(value.maxPerVersion) || value.maxPerVersion < 1 || value.maxPerVersion > OPENING_FEEDBACK_MAX_PER_VERSION_MAX)) {
    add(`${path}.maxPerVersion`, 'OPENING_INVALID_MAX_PER_VERSION', `Opening feedbackPrompt maxPerVersion must be 1..${OPENING_FEEDBACK_MAX_PER_VERSION_MAX}`)
  }
}

function validateReplay(value: unknown, path: string, add: AddIssue): void {
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_REPLAY', 'Opening replay must be an object')
    return
  }
  checkUnknownFields(value, ['fromSettings', 'fromModuleMenu'], path, add)
  checkOptionalBoolean(value.fromSettings, `${path}.fromSettings`, add)
  checkOptionalBoolean(value.fromModuleMenu, `${path}.fromModuleMenu`, add)
}

/** Validates one named block (grouped key or typed item without its kind). */
function validateOpeningBlock(kind: string, value: unknown, path: string, add: AddIssue, options: OpeningValidationOptions): void {
  switch (kind) {
    case 'splash':
      return validateSplash(value, path, add)
    case 'intro':
      return validateIntro(value, path, add)
    case 'tutorial':
      return validateTutorial(value, path, add)
    case 'whatsNew':
      return validateWhatsNew(value, path, add, options)
    case 'checklist':
      return validateChecklist(value, path, add)
    case 'permissionsPrimer':
      return validatePermissionsPrimer(value, path, add, options)
    case 'firstRunSetup':
      return validateFirstRunSetup(value, path, add)
    case 'quickStart':
      return validateQuickStart(value, path, add)
    case 'announcement':
      return validateAnnouncement(value, path, add)
    case 'feedbackPrompt':
      return validateFeedbackPrompt(value, path, add)
    case 'replay':
      return validateReplay(value, path, add)
    default:
      return
  }
}

/** Every media asset declared by a grouped `opening`, with its JSON path. */
export function collectOpeningAssets(opening: unknown): Array<{asset: GreenfieldModuleOpeningAsset; path: string}> {
  const found: Array<{asset: GreenfieldModuleOpeningAsset; path: string}> = []
  if (!isPlainObject(opening)) return found
  const collect = (value: unknown, path: string) => {
    if (isPlainObject(value) && value.media !== undefined) found.push({asset: value.media as GreenfieldModuleOpeningAsset, path: `${path}.media`})
    if (isPlainObject(value) && value.image !== undefined) found.push({asset: value.image as GreenfieldModuleOpeningAsset, path: `${path}.image`})
  }
  collect(opening.splash, '$.opening.splash')
  const steps = (block: unknown): unknown[] => (isPlainObject(block) && Array.isArray(block.steps) ? block.steps : [])
  steps(opening.intro).forEach((step, index) => collect(step, `$.opening.intro.steps[${index}]`))
  steps(opening.tutorial).forEach((step, index) => collect(step, `$.opening.tutorial.steps[${index}]`))
  const actions = isPlainObject(opening.quickStart) && Array.isArray(opening.quickStart.actions) ? opening.quickStart.actions : []
  actions.forEach((action, index) => collect(action, `$.opening.quickStart.actions[${index}]`))
  return found
}

/** Every media asset declared by typed `onboarding.items[]`, with its path. */
export function collectOnboardingAssets(items: unknown): Array<{asset: GreenfieldModuleOpeningAsset; path: string}> {
  const found: Array<{asset: GreenfieldModuleOpeningAsset; path: string}> = []
  if (!Array.isArray(items)) return found
  items.forEach((item, index) => {
    if (!isPlainObject(item)) return
    const base = `$.onboarding.items[${index}]`
    if (item.media !== undefined) found.push({asset: item.media as GreenfieldModuleOpeningAsset, path: `${base}.media`})
    if (item.image !== undefined) found.push({asset: item.image as GreenfieldModuleOpeningAsset, path: `${base}.image`})
    const steps = Array.isArray(item.steps) ? item.steps : []
    steps.forEach((step, stepIndex) => {
      if (isPlainObject(step) && step.image !== undefined) {
        found.push({asset: step.image as GreenfieldModuleOpeningAsset, path: `${base}.steps[${stepIndex}].image`})
      }
    })
    const actions = Array.isArray(item.actions) ? item.actions : []
    actions.forEach((action, actionIndex) => {
      if (isPlainObject(action) && action.image !== undefined) {
        found.push({asset: action.image as GreenfieldModuleOpeningAsset, path: `${base}.actions[${actionIndex}].image`})
      }
    })
  })
  return found
}

/** True when the grouped `opening` declares any media asset. */
export function hasOpeningMedia(opening: unknown): boolean {
  return collectOpeningAssets(opening).length > 0
}

/** Sum of declared `sizeBytes` across assets (0 when none declare one). */
export function openingDeclaredMediaBytes(assets: Array<{asset: GreenfieldModuleOpeningAsset}>): number {
  return assets.reduce((total, {asset}) => total + (typeof asset.sizeBytes === 'number' ? asset.sizeBytes : 0), 0)
}

/**
 * Validates a v1 grouped `opening` value. `value === undefined` is valid
 * (the section is optional); anything else must be a non-empty object whose
 * blocks satisfy the §6 rules. Issues are reported through `add`, mirroring
 * the manifest validator's style, so callers choose whether to collect or
 * throw.
 */
export function validateOpening(value: unknown, path: string, add: AddIssue, options: OpeningValidationOptions = {}): void {
  if (value === undefined) return
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_OPENING', 'Opening must be an object')
    return
  }
  for (const key of Object.keys(value)) {
    if (!(OPENING_KINDS as readonly string[]).includes(key)) {
      add(`${path}.${key}`, 'UNKNOWN_OPENING_BLOCK', `Unknown opening block ${key}`)
    }
  }
  if (Object.keys(value).length < 1) {
    add(path, 'OPENING_INVALID_OPENING', 'Opening must declare at least one element')
    return
  }
  for (const kind of OPENING_KINDS) {
    const block = (value as Record<string, unknown>)[kind]
    if (block !== undefined) validateOpeningBlock(kind, block, `${path}.${kind}`, add, options)
  }
  // Rule 4 (manifest time): declared media sizes must fit the 12 MiB cap.
  const declared = openingDeclaredMediaBytes(collectOpeningAssets(value))
  if (declared > OPENING_MAX_TOTAL_MEDIA_BYTES) {
    add(path, 'OPENING_MEDIA_TOO_LARGE', `Opening media must total at most ${OPENING_MAX_TOTAL_MEDIA_BYTES} bytes`)
  }
}

/**
 * True when the `onboarding` section carries at least one item with a
 * string `kind` — the typed 2.1.0 form, as opposed to untyped legacy items.
 */
export function hasTypedOnboardingItems(value: unknown): boolean {
  if (!isPlainObject(value) || !Array.isArray(value.items)) return false
  return value.items.some(item => isPlainObject(item) && typeof item.kind === 'string')
}

/**
 * Validates a Standard 2 typed `onboarding` section. `value === undefined`
 * is valid. A section versioned 2.0.0 whose items carry no `kind` is
 * untyped legacy content: the generic versioned-section rules apply and
 * this function does nothing. Typed items require section 2.1.0 (rule 10).
 */
export function validateOnboardingItems(value: unknown, path: string, add: AddIssue, options: OpeningValidationOptions = {}): void {
  if (value === undefined) return
  if (!isPlainObject(value)) {
    add(path, 'OPENING_INVALID_ONBOARDING', 'Onboarding must be an object')
    return
  }
  const items = value.items
  if (items === undefined) return
  if (!Array.isArray(items)) {
    add(`${path}.items`, 'OPENING_INVALID_ONBOARDING_ITEMS', 'Onboarding items must be an array')
    return
  }
  if (items.length === 0) return
  const typed = hasTypedOnboardingItems(value)
  if (!typed) return
  // Rule 10: typed items are section 2.1.0 — both the section's own version
  // and the `sectionVersions.onboarding` entry must say so.
  if (value.version !== OPENING_SECTION_VERSION) {
    add(`${path}.version`, 'OPENING_SECTION_VERSION_MISMATCH', `Typed onboarding items require section version ${OPENING_SECTION_VERSION}`)
  }
  if (options.sectionVersion !== undefined && options.sectionVersion !== OPENING_SECTION_VERSION) {
    add('$.sectionVersions.onboarding', 'OPENING_SECTION_VERSION_MISMATCH', `Typed onboarding items require sectionVersions.onboarding ${OPENING_SECTION_VERSION}`)
  }
  const seenKinds = new Set<string>()
  items.forEach((item, index) => {
    const itemPath = `${path}.items[${index}]`
    if (!isPlainObject(item)) {
      add(itemPath, 'OPENING_INVALID_ONBOARDING_ITEM', 'Onboarding item must be an object')
      return
    }
    const kind = item.kind
    if (typeof kind !== 'string' || !(OPENING_KINDS as readonly string[]).includes(kind)) {
      add(`${itemPath}.kind`, 'UNKNOWN_ONBOARDING_KIND', `Unknown onboarding kind ${String(kind)}`)
      return
    }
    if (seenKinds.has(kind)) {
      add(`${itemPath}.kind`, 'OPENING_DUPLICATE_KIND', `Duplicate onboarding kind ${kind}: one item per element`)
    }
    seenKinds.add(kind)
    const {kind: _kind, ...block} = item
    validateOpeningBlock(kind, block, itemPath, add, options)
  })
  // Rule 4 (manifest time): declared media sizes must fit the 12 MiB cap.
  const declared = openingDeclaredMediaBytes(collectOnboardingAssets(items))
  if (declared > OPENING_MAX_TOTAL_MEDIA_BYTES) {
    add(path, 'OPENING_MEDIA_TOO_LARGE', `Opening media must total at most ${OPENING_MAX_TOTAL_MEDIA_BYTES} bytes`)
  }
}

/**
 * Grouped v1 `opening` -> typed Standard 2 `onboarding.items[]`, in the
 * canonical element order. Deterministic: same input, same items.
 */
export function openingItemsFromGrouped(opening: GreenfieldModuleOpening): GreenfieldModuleOnboardingItem[] {
  const items: GreenfieldModuleOnboardingItem[] = []
  for (const kind of OPENING_KINDS) {
    const block = opening[kind]
    if (block !== undefined) {
      items.push({kind, ...block} as GreenfieldModuleOnboardingItem)
    }
  }
  return items
}

/**
 * Typed `onboarding.items[]` -> grouped v1 `opening`. The inverse of
 * openingItemsFromGrouped for a validated section (at most one item per
 * kind); a duplicate kind keeps the first item.
 */
export function groupedOpeningFromItems(items: GreenfieldModuleOnboardingItem[]): GreenfieldModuleOpening {
  const opening: GreenfieldModuleOpening = {}
  for (const item of items) {
    const {kind, ...block} = item as GreenfieldModuleOnboardingItem & {kind: string}
    if (!(kind in opening)) {
      ;(opening as Record<string, unknown>)[kind] = block
    }
  }
  return opening
}

export type OpeningPackageFile = {
  sha256: string
  sizeBytes: number
}

/**
 * Rules 2, 3 and 4 against package bytes. `files` maps a package-relative
 * path to the file the package actually contains. This is the publish-time
 * enforcement: the manifest validator has no package bytes, so it cannot
 * run these — the publish/ingest path calls this with the package contents
 * (and the Forge asset endpoint, when it lands, is what puts the bytes
 * there for generated modules).
 */
export function validateOpeningAssetsAgainstPackage(
  assets: Array<{asset: GreenfieldModuleOpeningAsset; path: string}>,
  files: Map<string, OpeningPackageFile>,
  add: AddIssue,
): void {
  let totalActual = 0
  for (const {asset, path} of assets) {
    const file = files.get(asset.path)
    if (!file) {
      add(path, 'OPENING_ASSET_MISSING', `Opening asset ${asset.path} is not in the package`)
      continue
    }
    totalActual += file.sizeBytes
    if (file.sha256.toLowerCase() !== asset.sha256.toLowerCase()) {
      add(`${path}.sha256`, 'OPENING_ASSET_DIGEST_MISMATCH', `Opening asset ${asset.path} sha256 does not match the package file`)
    }
    if (typeof asset.sizeBytes === 'number' && asset.sizeBytes !== file.sizeBytes) {
      add(`${path}.sizeBytes`, 'OPENING_ASSET_SIZE_MISMATCH', `Opening asset ${asset.path} sizeBytes does not match the package file`)
    }
  }
  if (totalActual > OPENING_MAX_TOTAL_MEDIA_BYTES) {
    add('$', 'OPENING_MEDIA_TOO_LARGE', `Opening media must total at most ${OPENING_MAX_TOTAL_MEDIA_BYTES} bytes`)
  }
}
