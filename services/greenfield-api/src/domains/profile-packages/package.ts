import {randomUUID} from 'node:crypto'
import {
  GREENFIELD_APPEARANCE_TEXT_SCALE_MAX,
  GREENFIELD_APPEARANCE_TEXT_SCALE_MIN,
} from '@modula/greenfield-contracts'
import {validateAppPreferencePatch} from '../../settings-v2/preferences.js'
import {validateProfileTabsSection, type ProfileTabSectionEntry} from '../profile-tabs/package-section.js'

/**
 * The `modula.profile` v1 package format (Profile Packages design §2/§3).
 *
 * A profile package is ARRANGEMENT only: tabs, Board layout, installed
 * references, shareable settings and identity *suggestions*. Content and
 * account-private state (credentials, messages, drafts, Nodus/Moliboo state,
 * social graph, device state) can never appear — enforced three ways:
 * (1) this module is an allowlist: every level is closed, unknown keys are
 * rejected; (2) a deep denylist scan rejects excluded-class key names at any
 * depth, defence in depth against hand-crafted files; (3) the export path
 * composes documents field-by-field via `composeExportDocument`, never by
 * serialising an account object.
 *
 * Pure module: no database, no I/O. Every rejection throws
 * `{code: 'VALIDATION_FAILED'}`.
 */

export const PROFILE_PACKAGE_FORMAT = 'modula.profile'
export const PROFILE_PACKAGE_FORMAT_VERSION = 1
export const PROFILE_PACKAGE_MAX_BYTES = 256 * 1024
export const PROFILE_NAME_MAX = 80
export const MAX_TABS = 12
export const MAX_BOARD_WIDGET_IDS = 48
export const MAX_INSTALLED = 200
export const MAX_FEATURED_MODULE_IDS = 20

export type ProfilePackageSourceType = 'original' | 'fork' | 'import'
export type ProfilePackageSource = {
  type: ProfilePackageSourceType
  forkedFromHandle?: string
  forkedFromName?: string
}
export type ProfileIdentity = {
  displayName?: string
  bio?: string
  avatarUri?: string
  coverUri?: string
  coverColour?: string
}
export type ProfileTabKind = 'builtin' | 'module' | 'app' | 'panel' | 'game' | 'feed'
export type ProfileTab = {id: string; kind: ProfileTabKind; artefactId?: string}
export type ProfileInstalledKind = 'module' | 'app' | 'panel' | 'game' | 'plugin' | 'extension' | 'feed'
export type ProfileInstalledRef = {artefactId: string; kind: ProfileInstalledKind; version: string | null}
export type ProfileAssembly = {
  tabs: ProfileTab[]
  boardWidgetIds: string[]
  installed: ProfileInstalledRef[]
  featuredModuleIds: string[]
  profileTabs?: ProfileTabSectionEntry[]
}
export type ProfileAppearance = {
  mode: string
  variant: string
  surface: string
  accentId: string
  customAccent: string | null
  textScale: number
  boldText: boolean
  reduceMotion: boolean
  reduceTransparency: boolean
  increaseContrast: boolean
}
export type ProfileSettings = {
  appearance?: ProfileAppearance
  preferences?: Record<string, boolean | string>
}
export type ProfilePackageDocument = {
  format: typeof PROFILE_PACKAGE_FORMAT
  formatVersion: typeof PROFILE_PACKAGE_FORMAT_VERSION
  packageId: string
  name: string
  exportedAt: string
  generator: string
  source: ProfilePackageSource
  identity: ProfileIdentity
  assembly: ProfileAssembly
  settings: ProfileSettings
}
/** The three stored sections of an assembly profile row. */
export type ProfileSections = {identity: ProfileIdentity; assembly: ProfileAssembly; settings: ProfileSettings}

const TAB_KINDS = new Set<string>(['builtin', 'module', 'app', 'panel', 'game', 'feed'])
const INSTALLED_KINDS = new Set<string>(['module', 'app', 'panel', 'game', 'plugin', 'extension', 'feed'])
// Same value sets as AppearanceService (src/domains/appearance/service.ts).
const APPEARANCE_MODES = new Set(['system', 'light', 'dim', 'dark', 'oled'])
const APPEARANCE_VARIANTS = new Set(['standard', 'forest', 'ocean', 'plum', 'espresso', 'spaceGray'])
const APPEARANCE_SURFACES = new Set(['native', 'solid', 'glass', 'glay', 'minimalSpatial', 'skeuomorphic', 'neomorphic'])

const TAB_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/
const ARTEFACT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const COLOUR_PATTERN = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/**
 * Excluded-class key names (design §3), matched as substrings of the
 * normalised key (lowercased, non-alphanumerics stripped) so `accessToken`,
 * `nodusMemory`, `date_of_birth` and `settings.appearance.password` are all
 * caught at any depth. No legitimate package key contains any of these.
 */
const DENIED_KEY_PARTS = [
  'token', 'password', 'passwd', 'secret', 'credential', 'apikey', 'privatekey',
  'draft', 'message', 'conversation', 'memory', 'email', 'dateofbirth', 'dob',
  'applock', 'passkey', 'totp', 'recovery', 'payment', 'cardnumber', 'iban',
  'pushtoken', 'device', 'session', 'cookie', 'follower', 'following', 'follows',
  'block', 'mute', 'moliboo', 'nodus', 'phone', 'attachment', 'binary',
] as const

function invalid(message: string): never {
  throw Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const permitted = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!permitted.has(key)) invalid(`Unknown field ${where ? `${where}.` : ''}${key}`)
  }
}

function normaliseKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Deep scan: reject any excluded-class key name anywhere in the raw input. */
export function assertNoExcludedKeys(input: unknown): void {
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!isRecord(value)) return
    for (const [key, child] of Object.entries(value)) {
      const normalised = normaliseKey(key)
      for (const part of DENIED_KEY_PARTS) {
        if (normalised.includes(part)) invalid(`Excluded field in profile package: ${key}`)
      }
      visit(child)
    }
  }
  visit(input)
}

function requireString(value: unknown, where: string, maxLength: number, minLength = 0): string {
  if (typeof value !== 'string') invalid(`${where} must be a string`)
  if (value.length < minLength || value.length > maxLength) invalid(`${where} must be ${minLength}..${maxLength} characters`)
  return value
}

function optionalString(value: unknown, where: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined
  return requireString(value, where, maxLength)
}

function requireBoolean(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') invalid(`${where} must be a boolean`)
  return value
}

function publicUrl(value: unknown, where: string): string {
  const url = requireString(value, where, 2048, 1)
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    invalid(`${where} must be a public URL`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') invalid(`${where} must be a public URL`)
  return url
}

export function validateProfileName(input: unknown): string {
  if (typeof input !== 'string') invalid('Profile name must be a string')
  const name = input.trim()
  if (name.length < 1 || name.length > PROFILE_NAME_MAX) invalid(`Profile name must be 1..${PROFILE_NAME_MAX} characters`)
  return name
}

export function validateVisibility(input: unknown): 'private' | 'public' {
  if (input !== 'private' && input !== 'public') invalid('visibility must be private or public')
  return input
}

export function validateIdentitySection(input: unknown): ProfileIdentity {
  assertNoExcludedKeys(input)
  if (!isRecord(input)) invalid('identity must be an object')
  rejectUnknownKeys(input, ['displayName', 'bio', 'avatarUri', 'coverUri', 'coverColour'], 'identity')
  const identity: ProfileIdentity = {}
  const displayName = optionalString(input.displayName, 'identity.displayName', 120)
  if (displayName !== undefined) identity.displayName = displayName
  const bio = optionalString(input.bio, 'identity.bio', 500)
  if (bio !== undefined) identity.bio = bio
  if (input.avatarUri !== undefined) identity.avatarUri = publicUrl(input.avatarUri, 'identity.avatarUri')
  if (input.coverUri !== undefined) identity.coverUri = publicUrl(input.coverUri, 'identity.coverUri')
  if (input.coverColour !== undefined) {
    const colour = requireString(input.coverColour, 'identity.coverColour', 9, 4)
    if (!COLOUR_PATTERN.test(colour)) invalid('identity.coverColour must be a hex colour')
    identity.coverColour = colour
  }
  return identity
}

function validateTabs(input: unknown): ProfileTab[] {
  if (!Array.isArray(input)) invalid('assembly.tabs must be an array')
  if (input.length > MAX_TABS) invalid(`assembly.tabs is limited to ${MAX_TABS} entries`)
  const seen = new Set<string>()
  return input.map((raw, index) => {
    const where = `assembly.tabs[${index}]`
    if (!isRecord(raw)) invalid(`${where} must be an object`)
    rejectUnknownKeys(raw, ['id', 'kind', 'artefactId'], where)
    const id = requireString(raw.id, `${where}.id`, 80, 1)
    if (!TAB_ID_PATTERN.test(id)) invalid(`${where}.id is not a valid tab id`)
    if (seen.has(id)) invalid(`Duplicate tab id: ${id}`)
    seen.add(id)
    if (typeof raw.kind !== 'string' || !TAB_KINDS.has(raw.kind)) invalid(`${where}.kind is not a valid tab kind`)
    const tab: ProfileTab = {id, kind: raw.kind as ProfileTabKind}
    if (raw.artefactId !== undefined) {
      if (tab.kind === 'builtin') invalid(`${where}.artefactId is not allowed for builtin tabs`)
      const artefactId = requireString(raw.artefactId, `${where}.artefactId`, 200, 1)
      if (!ARTEFACT_ID_PATTERN.test(artefactId)) invalid(`${where}.artefactId is not a valid artefact id`)
      tab.artefactId = artefactId
    }
    return tab
  })
}

function validateStringIdList(input: unknown, where: string, maxItems: number, pattern: RegExp, label: string): string[] {
  if (!Array.isArray(input)) invalid(`${where} must be an array`)
  if (input.length > maxItems) invalid(`${where} is limited to ${maxItems} entries`)
  const seen = new Set<string>()
  return input.map((raw, index) => {
    const id = requireString(raw, `${where}[${index}]`, 200, 1)
    if (!pattern.test(id)) invalid(`${where}[${index}] is not a valid ${label}`)
    if (seen.has(id)) invalid(`Duplicate ${label}: ${id}`)
    seen.add(id)
    return id
  })
}

function validateInstalled(input: unknown): ProfileInstalledRef[] {
  if (!Array.isArray(input)) invalid('assembly.installed must be an array')
  if (input.length > MAX_INSTALLED) invalid(`assembly.installed is limited to ${MAX_INSTALLED} entries`)
  const seen = new Set<string>()
  return input.map((raw, index) => {
    const where = `assembly.installed[${index}]`
    if (!isRecord(raw)) invalid(`${where} must be an object`)
    rejectUnknownKeys(raw, ['artefactId', 'kind', 'version'], where)
    const artefactId = requireString(raw.artefactId, `${where}.artefactId`, 200, 1)
    if (!ARTEFACT_ID_PATTERN.test(artefactId)) invalid(`${where}.artefactId is not a valid artefact id`)
    if (seen.has(artefactId)) invalid(`Duplicate installed artefact: ${artefactId}`)
    seen.add(artefactId)
    if (typeof raw.kind !== 'string' || !INSTALLED_KINDS.has(raw.kind)) invalid(`${where}.kind is not a valid artefact kind`)
    let version: string | null
    if (raw.version === null || raw.version === undefined) {
      version = null
    } else {
      version = requireString(raw.version, `${where}.version`, 64, 1)
      if (!VERSION_PATTERN.test(version)) invalid(`${where}.version is not a valid version string`)
    }
    return {artefactId, kind: raw.kind as ProfileInstalledKind, version}
  })
}

export function validateAssemblySection(input: unknown): ProfileAssembly {
  assertNoExcludedKeys(input)
  if (!isRecord(input)) invalid('assembly must be an object')
  rejectUnknownKeys(input, ['tabs', 'boardWidgetIds', 'installed', 'featuredModuleIds', 'profileTabs'], 'assembly')
  const assembly: ProfileAssembly = {
    tabs: input.tabs === undefined ? [] : validateTabs(input.tabs),
    boardWidgetIds: input.boardWidgetIds === undefined
      ? []
      : validateStringIdList(input.boardWidgetIds, 'assembly.boardWidgetIds', MAX_BOARD_WIDGET_IDS, TAB_ID_PATTERN, 'board widget id'),
    installed: input.installed === undefined ? [] : validateInstalled(input.installed),
    featuredModuleIds: input.featuredModuleIds === undefined
      ? []
      : validateStringIdList(input.featuredModuleIds, 'assembly.featuredModuleIds', MAX_FEATURED_MODULE_IDS, ARTEFACT_ID_PATTERN, 'artefact id'),
  }
  if (input.profileTabs !== undefined) {
    assembly.profileTabs = validateProfileTabsSection(input.profileTabs)
  }
  return assembly
}

export function emptyAssembly(): ProfileAssembly {
  return {tabs: [], boardWidgetIds: [], installed: [], featuredModuleIds: []}
}

function validateAppearance(input: unknown): ProfileAppearance {
  if (!isRecord(input)) invalid('settings.appearance must be an object')
  rejectUnknownKeys(input, [
    'mode', 'variant', 'surface', 'accentId', 'customAccent',
    'textScale', 'boldText', 'reduceMotion', 'reduceTransparency', 'increaseContrast',
  ], 'settings.appearance')
  if (typeof input.mode !== 'string' || !APPEARANCE_MODES.has(input.mode)) invalid('settings.appearance.mode is invalid')
  if (typeof input.variant !== 'string' || !APPEARANCE_VARIANTS.has(input.variant)) invalid('settings.appearance.variant is invalid')
  if (typeof input.surface !== 'string' || !APPEARANCE_SURFACES.has(input.surface)) invalid('settings.appearance.surface is invalid')
  const accentId = requireString(input.accentId, 'settings.appearance.accentId', 64, 1)
  let customAccent: string | null
  if (input.customAccent === null || input.customAccent === undefined) {
    customAccent = null
  } else {
    customAccent = requireString(input.customAccent, 'settings.appearance.customAccent', 32, 1)
  }
  if (typeof input.textScale !== 'number' || !Number.isFinite(input.textScale)
    || input.textScale < GREENFIELD_APPEARANCE_TEXT_SCALE_MIN
    || input.textScale > GREENFIELD_APPEARANCE_TEXT_SCALE_MAX) {
    invalid('settings.appearance.textScale is out of range')
  }
  return {
    mode: input.mode,
    variant: input.variant,
    surface: input.surface,
    accentId,
    customAccent,
    textScale: input.textScale,
    boldText: requireBoolean(input.boldText, 'settings.appearance.boldText'),
    reduceMotion: requireBoolean(input.reduceMotion, 'settings.appearance.reduceMotion'),
    reduceTransparency: requireBoolean(input.reduceTransparency, 'settings.appearance.reduceTransparency'),
    increaseContrast: requireBoolean(input.increaseContrast, 'settings.appearance.increaseContrast'),
  }
}

function validatePreferences(input: unknown): Record<string, boolean | string> {
  if (!isRecord(input)) invalid('settings.preferences must be an object')
  if (Object.keys(input).length === 0) return {}
  // Same rules as the live app-preferences store (APP_PREFERENCE_RULES):
  // unknown keys and wrong types fail the whole section.
  return validateAppPreferencePatch(input) as Record<string, boolean | string>
}

export function validateSettingsSection(input: unknown): ProfileSettings {
  assertNoExcludedKeys(input)
  if (!isRecord(input)) invalid('settings must be an object')
  rejectUnknownKeys(input, ['appearance', 'preferences'], 'settings')
  const settings: ProfileSettings = {}
  if (input.appearance !== undefined) settings.appearance = validateAppearance(input.appearance)
  if (input.preferences !== undefined) settings.preferences = validatePreferences(input.preferences)
  return settings
}

function validateSource(input: unknown): ProfilePackageSource {
  if (input === undefined) return {type: 'original'}
  if (!isRecord(input)) invalid('source must be an object')
  rejectUnknownKeys(input, ['type', 'forkedFromHandle', 'forkedFromName'], 'source')
  if (input.type !== 'original' && input.type !== 'fork' && input.type !== 'import') invalid('source.type is invalid')
  const source: ProfilePackageSource = {type: input.type}
  if (input.forkedFromHandle !== undefined || input.forkedFromName !== undefined) {
    if (input.type !== 'fork') invalid('source.forkedFrom* is only present for forks')
    if (input.forkedFromHandle !== undefined) source.forkedFromHandle = requireString(input.forkedFromHandle, 'source.forkedFromHandle', 64, 1)
    if (input.forkedFromName !== undefined) source.forkedFromName = requireString(input.forkedFromName, 'source.forkedFromName', PROFILE_NAME_MAX, 1)
  }
  return source
}

/**
 * Validates a full `modula.profile` document and returns the normalised
 * document (fresh objects, allowlisted keys only, canonical key order).
 * The stored sections of an import are the returned document's sections.
 */
export function validateProfilePackage(input: unknown): ProfilePackageDocument {
  assertNoExcludedKeys(input)
  if (!isRecord(input)) invalid('Profile package must be a JSON object')
  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > PROFILE_PACKAGE_MAX_BYTES) {
    invalid(`Profile package exceeds the ${PROFILE_PACKAGE_MAX_BYTES} byte limit`)
  }
  rejectUnknownKeys(input, ['format', 'formatVersion', 'packageId', 'name', 'exportedAt', 'generator', 'source', 'identity', 'assembly', 'settings'], '')
  if (input.format !== PROFILE_PACKAGE_FORMAT) invalid(`format must be ${PROFILE_PACKAGE_FORMAT}`)
  if (input.formatVersion !== PROFILE_PACKAGE_FORMAT_VERSION) invalid(`formatVersion must be ${PROFILE_PACKAGE_FORMAT_VERSION}`)
  const name = validateProfileName(input.name)
  let packageId: string = randomUUID()
  if (input.packageId !== undefined) {
    packageId = requireString(input.packageId, 'packageId', 64, 1)
    if (!UUID_PATTERN.test(packageId)) invalid('packageId must be a uuid')
  }
  let exportedAt = new Date().toISOString()
  if (input.exportedAt !== undefined) {
    exportedAt = requireString(input.exportedAt, 'exportedAt', 64, 1)
    if (Number.isNaN(Date.parse(exportedAt))) invalid('exportedAt must be an ISO timestamp')
  }
  const generator = input.generator === undefined ? 'modula-server' : requireString(input.generator, 'generator', 64, 1)
  return {
    format: PROFILE_PACKAGE_FORMAT,
    formatVersion: PROFILE_PACKAGE_FORMAT_VERSION,
    packageId,
    name,
    exportedAt,
    generator,
    source: validateSource(input.source),
    identity: input.identity === undefined ? {} : validateIdentitySection(input.identity),
    assembly: input.assembly === undefined ? emptyAssembly() : validateAssemblySection(input.assembly),
    settings: input.settings === undefined ? {} : validateSettingsSection(input.settings),
  }
}

/**
 * Composes the export document field-by-field from stored sections, with a
 * fresh packageId/exportedAt. The composed document is run back through the
 * validator's normaliser: the server never trusts its own stored shape
 * blindly on the way out.
 */
export function composeExportDocument(
  stored: {
    name: string
    origin: 'created' | 'imported' | 'fork'
    sourceHandle: string | null
    sourceName: string | null
    identity: unknown
    assembly: unknown
    settings: unknown
  },
  fresh: {packageId?: string; exportedAt?: Date} = {},
): ProfilePackageDocument {
  const source: ProfilePackageSource = stored.origin === 'fork'
    ? {
        type: 'fork',
        ...(stored.sourceHandle ? {forkedFromHandle: stored.sourceHandle} : {}),
        ...(stored.sourceName ? {forkedFromName: stored.sourceName} : {}),
      }
    : stored.origin === 'imported'
      ? {type: 'import'}
      : {type: 'original'}
  return validateProfilePackage({
    format: PROFILE_PACKAGE_FORMAT,
    formatVersion: PROFILE_PACKAGE_FORMAT_VERSION,
    packageId: fresh.packageId ?? randomUUID(),
    name: stored.name,
    exportedAt: (fresh.exportedAt ?? new Date()).toISOString(),
    generator: 'modula-server',
    source,
    identity: stored.identity ?? {},
    assembly: stored.assembly ?? {},
    settings: stored.settings ?? {},
  })
}
