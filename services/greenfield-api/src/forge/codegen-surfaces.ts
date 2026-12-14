/**
 * Forge module surfaces (generator overhaul, v8): profile tabs, widgets,
 * board surfaces and composer panels a module draft may declare.
 *
 * These are not standalone products and this file invents no contract for
 * them. Each group is the contribution group the live Standard 2.1.0
 * manifest already carries (`contributions.profileTabs` / `widgets` /
 * `boardSurfaces` / `composerPanels` in
 * packages/greenfield-module-manifest/src/contributions.ts), validated by
 * the same live manifest validator every generated module runs, and
 * registered by the release import under the existing contribution types
 * (profileTab / widget / boardSurface / composerPanel). Before v8 a Forge
 * draft simply could not declare them, so a generated module could never
 * appear as a profile tab, a widget, a board surface or a composer panel
 * however the draft was written.
 *
 * Honest limits, stated rather than papered over:
 * - A surface declaration is a declaration. The host renders the module's
 *   declarative frontend on that surface; codegen emits no per-surface
 *   code, because the manifest contract carries none.
 * - `widgets` is PARTIALLY_SUPPORTED in the runtime-support table: the
 *   contribution can be represented and registered, the complete
 *   Standard 2.0 widget runtime is not complete. Declaring one is real;
 *   promising it renders everywhere would not be.
 * - There is no standalone tab or widget product kind, and no theme draft
 *   type in this slice: `modula.theme.1` exists and is validated, but a
 *   Forge theme draft needs a forge_drafts CHECK migration (the migration
 *   queue is occupied) and a reviewed publish path, so it is named as a
 *   gap instead of half-wired here.
 * - Restricted system permissions (`profile-tabs:register`,
 *   `widgets:register`, ...) are refused for community modules by the
 *   permission scheme, exactly as `routes:register` already is for the
 *   route every generated module emits. The reviewed declaration is the
 *   consent surface; codegen never smuggles a restricted permission in.
 *   Composer insert capabilities are the exception that proves the rule:
 *   they write into the person's composer, they are ordinary declarable
 *   permissions, and a panel that wants one must declare it with a reason.
 */
import {fail} from './codegen-shared.js'

export type ForgeSurfacePlatform = 'ios' | 'android' | 'web' | 'desktop'

type SurfaceBase = {
  title: string
  description?: string
  platforms?: ForgeSurfacePlatform[]
  enabledByDefault?: boolean
}

export type ForgeDraftProfileTab = SurfaceBase & {
  tabId: string
  ownerOnly: boolean
  disabledByDefault: boolean
}

export type ForgeDraftWidget = SurfaceBase & {
  widgetId: string
  surface: 'profile' | 'board' | 'module'
}

export type ForgeDraftBoardSurface = SurfaceBase & {
  boardId: string
  surface: 'launcher' | 'summary' | 'panel'
}

export type ForgeDraftComposerPanelItem = {
  id: string
  title: string
  kind: 'text' | 'media'
  text?: string
  imageURL?: string
}

export type ForgeDraftComposerPanel = SurfaceBase & {
  panelId: string
  surface: 'chat' | 'comments' | 'creation' | 'stories'
  systemImage?: string
  capabilities: Array<'composer.insertText' | 'composer.insertMedia'>
  items?: ForgeDraftComposerPanelItem[]
}

export type ForgeDraftSurfaces = {
  profileTabs?: ForgeDraftProfileTab[]
  widgets?: ForgeDraftWidget[]
  boardSurfaces?: ForgeDraftBoardSurface[]
  composerPanels?: ForgeDraftComposerPanel[]
}

export const FORGE_SURFACE_LIMITS = {profileTabs: 8, widgets: 12, boardSurfaces: 8, composerPanels: 8} as const

const LOCAL_ID = /^[a-z][a-z0-9-]*$/
const PLATFORMS = new Set(['ios', 'android', 'web', 'desktop'])
const WIDGET_SURFACES = new Set(['profile', 'board', 'module'])
const BOARD_SURFACES = new Set(['launcher', 'summary', 'panel'])
const COMPOSER_SURFACES = new Set(['chat', 'comments', 'creation', 'stories'])
const COMPOSER_CAPABILITIES = new Set(['composer.insertText', 'composer.insertMedia'])

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('FORGE_UNGENERATABLE', `${what} must be an object`)
  }
  return value as Record<string, unknown>
}

function onlyFields(value: Record<string, unknown>, allowed: string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail('FORGE_UNGENERATABLE', `${what} has a field Forge does not know: ${key}. Allowed fields are ${allowed.join(', ')}`)
    }
  }
}

function localId(value: unknown, what: string): string {
  if (typeof value !== 'string' || !LOCAL_ID.test(value) || value.length > 80) {
    fail('FORGE_UNGENERATABLE', `${what} must be a lowercase slug (a-z, 0-9, hyphens, starting with a letter), at most 80 characters`)
  }
  return value as string
}

function base(value: Record<string, unknown>, what: string): SurfaceBase {
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 120) {
    fail('FORGE_UNGENERATABLE', `${what}.title must be 1..120 characters — it is the label people see`)
  }
  if (value.description !== undefined && (typeof value.description !== 'string' || !value.description.trim() || value.description.length > 1000)) {
    fail('FORGE_UNGENERATABLE', `${what}.description must be 1..1000 characters`)
  }
  let platforms: ForgeSurfacePlatform[] | undefined
  if (value.platforms !== undefined) {
    if (!Array.isArray(value.platforms) || value.platforms.length < 1 || value.platforms.length > 4
      || value.platforms.some(platform => typeof platform !== 'string' || !PLATFORMS.has(platform))) {
      fail('FORGE_UNGENERATABLE', `${what}.platforms must be 1..4 of ios, android, web, desktop (a surface is something people see, so server is not one)`)
    }
    if (new Set(value.platforms).size !== value.platforms.length) {
      fail('FORGE_UNGENERATABLE', `${what}.platforms must not repeat a platform`)
    }
    platforms = [...value.platforms] as ForgeSurfacePlatform[]
  }
  if (value.enabledByDefault !== undefined && typeof value.enabledByDefault !== 'boolean') {
    fail('FORGE_UNGENERATABLE', `${what}.enabledByDefault must be true or false`)
  }
  return {
    title: value.title as string,
    ...(value.description !== undefined ? {description: value.description as string} : {}),
    ...(platforms ? {platforms} : {}),
    ...(value.enabledByDefault !== undefined ? {enabledByDefault: value.enabledByDefault as boolean} : {}),
  }
}

function group<T>(draft: Record<string, unknown>, name: keyof typeof FORGE_SURFACE_LIMITS, idOf: (entry: T) => string, parse: (entry: Record<string, unknown>, what: string) => T): T[] | undefined {
  const value = draft[name]
  if (value === undefined) return undefined
  if (!Array.isArray(value)) fail('FORGE_UNGENERATABLE', `Draft ${name} must be an array`)
  if (value.length > FORGE_SURFACE_LIMITS[name]) {
    fail('FORGE_UNGENERATABLE', `A module declares at most ${FORGE_SURFACE_LIMITS[name]} ${name}; more than that is a second module, not a longer list`)
  }
  const entries = value.map((entry, index) => parse(record(entry, `Draft ${name}[${index}]`), `Draft ${name}[${index}]`))
  const seen = new Set<string>()
  for (const entry of entries) {
    const id = idOf(entry)
    if (seen.has(id)) fail('FORGE_UNGENERATABLE', `Duplicate ${name} id: ${id}. Every surface needs its own id so people can turn them on and off separately`)
    seen.add(id)
  }
  return entries
}

const BASE_FIELDS = ['title', 'description', 'platforms', 'enabledByDefault']

/**
 * Strict surface parsing, in the same posture as the rest of the draft
 * parser: anything the manifest contract cannot express fails closed with
 * a sentence a person can act on, never a silent drop.
 */
export function parseModuleSurfaces(
  draft: Record<string, unknown>,
  permissions: Array<{permission: string; reason: string}>,
): ForgeDraftSurfaces {
  const out: ForgeDraftSurfaces = {}

  const profileTabs = group<ForgeDraftProfileTab>(draft, 'profileTabs', entry => entry.tabId, (entry, what) => {
    onlyFields(entry, ['tabId', ...BASE_FIELDS, 'ownerOnly', 'disabledByDefault'], what)
    if (typeof entry.ownerOnly !== 'boolean') {
      fail('FORGE_UNGENERATABLE', `${what}.ownerOnly must be true or false — say plainly whether visitors may see this tab`)
    }
    if (typeof entry.disabledByDefault !== 'boolean') {
      fail('FORGE_UNGENERATABLE', `${what}.disabledByDefault must be true or false`)
    }
    // One fact, two spellings: the manifest contract carries
    // disabledByDefault, but the contributions list reads enabledByDefault
    // (and defaults it to true) to decide a tab's state with no stored
    // preference. Refuse a draft where they disagree, and always carry
    // both, reconciled — otherwise a tab declared off is served on.
    if (typeof entry.enabledByDefault === 'boolean' && entry.enabledByDefault === entry.disabledByDefault) {
      fail('FORGE_UNGENERATABLE', `${what} says enabledByDefault and disabledByDefault are both ${entry.disabledByDefault} — a tab starts on or off, not both; set disabledByDefault and let Forge carry the other`)
    }
    return {
      tabId: localId(entry.tabId, `${what}.tabId`),
      ...base(entry, what),
      enabledByDefault: !(entry.disabledByDefault as boolean),
      ownerOnly: entry.ownerOnly as boolean,
      disabledByDefault: entry.disabledByDefault as boolean,
    }
  })
  if (profileTabs) out.profileTabs = profileTabs

  const widgets = group<ForgeDraftWidget>(draft, 'widgets', entry => entry.widgetId, (entry, what) => {
    onlyFields(entry, ['widgetId', ...BASE_FIELDS, 'surface'], what)
    if (typeof entry.surface !== 'string' || !WIDGET_SURFACES.has(entry.surface)) {
      fail('FORGE_UNGENERATABLE', `${what}.surface must be profile, board or module`)
    }
    return {widgetId: localId(entry.widgetId, `${what}.widgetId`), ...base(entry, what), surface: entry.surface as ForgeDraftWidget['surface']}
  })
  if (widgets) out.widgets = widgets

  const boardSurfaces = group<ForgeDraftBoardSurface>(draft, 'boardSurfaces', entry => entry.boardId, (entry, what) => {
    onlyFields(entry, ['boardId', ...BASE_FIELDS, 'surface'], what)
    if (typeof entry.surface !== 'string' || !BOARD_SURFACES.has(entry.surface)) {
      fail('FORGE_UNGENERATABLE', `${what}.surface must be launcher, summary or panel`)
    }
    return {boardId: localId(entry.boardId, `${what}.boardId`), ...base(entry, what), surface: entry.surface as ForgeDraftBoardSurface['surface']}
  })
  if (boardSurfaces) out.boardSurfaces = boardSurfaces

  const composerPanels = group<ForgeDraftComposerPanel>(draft, 'composerPanels', entry => entry.panelId, (entry, what) => {
    onlyFields(entry, ['panelId', ...BASE_FIELDS, 'surface', 'systemImage', 'capabilities', 'items'], what)
    if (typeof entry.surface !== 'string' || !COMPOSER_SURFACES.has(entry.surface)) {
      fail('FORGE_UNGENERATABLE', `${what}.surface must be chat, comments, creation or stories`)
    }
    if (entry.systemImage !== undefined && (typeof entry.systemImage !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(entry.systemImage))) {
      fail('FORGE_UNGENERATABLE', `${what}.systemImage must be an SF Symbol style name (lowercase letters, digits, dot, underscore, hyphen)`)
    }
    if (!Array.isArray(entry.capabilities) || entry.capabilities.length < 1 || entry.capabilities.length > 2
      || entry.capabilities.some(capability => typeof capability !== 'string' || !COMPOSER_CAPABILITIES.has(capability))) {
      fail('FORGE_UNGENERATABLE', `${what}.capabilities must be composer.insertText, composer.insertMedia, or both — a composer panel may only hand the host a pick`)
    }
    const capabilities = [...entry.capabilities] as ForgeDraftComposerPanel['capabilities']
    if (new Set(capabilities).size !== capabilities.length) {
      fail('FORGE_UNGENERATABLE', `${what}.capabilities must not repeat a capability`)
    }
    for (const capability of capabilities) {
      if (!permissions.some(permission => permission.permission === capability)) {
        fail('FORGE_UNGENERATABLE', `${what} wants ${capability}, which writes into the person's composer. Declare that permission on the draft with a reason people can read, or drop the capability`)
      }
    }
    let items: ForgeDraftComposerPanelItem[] | undefined
    if (entry.items !== undefined) {
      if (!Array.isArray(entry.items) || entry.items.length > 50) {
        fail('FORGE_UNGENERATABLE', `${what}.items must be an array of at most 50 items`)
      }
      const seenItems = new Set<string>()
      items = entry.items.map((raw, index) => {
        const itemWhat = `${what}.items[${index}]`
        const item = record(raw, itemWhat)
        onlyFields(item, ['id', 'title', 'kind', 'text', 'imageURL'], itemWhat)
        const id = localId(item.id, `${itemWhat}.id`)
        if (seenItems.has(id)) fail('FORGE_UNGENERATABLE', `Duplicate composer panel item id: ${id}`)
        seenItems.add(id)
        if (typeof item.title !== 'string' || !item.title.trim() || item.title.length > 120) {
          fail('FORGE_UNGENERATABLE', `${itemWhat}.title must be 1..120 characters — it is the label people tap`)
        }
        if (item.kind === 'text') {
          if (!capabilities.includes('composer.insertText')) {
            fail('FORGE_UNGENERATABLE', `${itemWhat} is a text item, but the panel does not declare composer.insertText`)
          }
          if (typeof item.text !== 'string' || !item.text.length || item.text.length > 2000) {
            fail('FORGE_UNGENERATABLE', `${itemWhat}.text must be 1..2000 characters`)
          }
          if (item.imageURL !== undefined) fail('FORGE_UNGENERATABLE', `${itemWhat} is a text item, so it carries no imageURL`)
          return {id, title: item.title as string, kind: 'text' as const, text: item.text as string}
        }
        if (item.kind === 'media') {
          if (!capabilities.includes('composer.insertMedia')) {
            fail('FORGE_UNGENERATABLE', `${itemWhat} is a media item, but the panel does not declare composer.insertMedia`)
          }
          if (typeof item.imageURL !== 'string' || !/^https:\/\//.test(item.imageURL) || item.imageURL.length > 2000) {
            fail('FORGE_UNGENERATABLE', `${itemWhat}.imageURL must be an https URL of at most 2000 characters`)
          }
          if (item.text !== undefined) fail('FORGE_UNGENERATABLE', `${itemWhat} is a media item, so it carries no text`)
          return {id, title: item.title as string, kind: 'media' as const, imageURL: item.imageURL as string}
        }
        fail('FORGE_UNGENERATABLE', `${itemWhat}.kind must be text or media`)
      })
    }
    return {
      panelId: localId(entry.panelId, `${what}.panelId`),
      ...base(entry, what),
      surface: entry.surface as ForgeDraftComposerPanel['surface'],
      ...(entry.systemImage !== undefined ? {systemImage: entry.systemImage as string} : {}),
      capabilities,
      ...(items ? {items} : {}),
    }
  })
  if (composerPanels) out.composerPanels = composerPanels

  return out
}

function emittedBase(entry: SurfaceBase): Record<string, unknown> {
  return {
    title: entry.title,
    ...(entry.description !== undefined ? {description: entry.description} : {}),
    ...(entry.platforms !== undefined ? {platforms: [...entry.platforms]} : {}),
    ...(entry.enabledByDefault !== undefined ? {enabledByDefault: entry.enabledByDefault} : {}),
  }
}

/**
 * The contribution groups for the generated manifest. Ids are derived from
 * the module id, like every other generated contribution, so a draft can
 * never claim another module's namespace. A draft with no surfaces emits
 * nothing at all — its bytes are the bytes it always had.
 */
export function surfaceContributions(moduleId: string, surfaces: ForgeDraftSurfaces): Record<string, unknown> {
  return {
    ...(surfaces.profileTabs?.length ? {
      profileTabs: surfaces.profileTabs.map(tab => ({
        id: `${moduleId}.profile-tab.${tab.tabId}`,
        ...emittedBase(tab),
        // Derived, never copied: the server reads this field, so it must
        // be the negation of the declaration even for a caller that built
        // the surfaces without the parser.
        enabledByDefault: !tab.disabledByDefault,
        ownerOnly: tab.ownerOnly,
        disabledByDefault: tab.disabledByDefault,
      })),
    } : {}),
    ...(surfaces.widgets?.length ? {
      widgets: surfaces.widgets.map(widget => ({
        id: `${moduleId}.widget.${widget.widgetId}`,
        ...emittedBase(widget),
        widgetId: widget.widgetId,
        surface: widget.surface,
      })),
    } : {}),
    ...(surfaces.boardSurfaces?.length ? {
      boardSurfaces: surfaces.boardSurfaces.map(board => ({
        id: `${moduleId}.board.${board.boardId}`,
        ...emittedBase(board),
        surface: board.surface,
      })),
    } : {}),
    ...(surfaces.composerPanels?.length ? {
      composerPanels: surfaces.composerPanels.map(panel => ({
        id: `${moduleId}.composer-panel.${panel.panelId}`,
        ...emittedBase(panel),
        surface: panel.surface,
        ...(panel.systemImage !== undefined ? {systemImage: panel.systemImage} : {}),
        capabilities: [...panel.capabilities],
        ...(panel.items !== undefined ? {items: panel.items.map(item => ({...item}))} : {}),
      })),
    } : {}),
  }
}

/**
 * Survival failures: every declared surface must be in the generated
 * manifest exactly as declared, and nothing undeclared may appear. The
 * live manifest validator proves the groups are valid; this proves
 * codegen neither dropped nor rewrote them.
 */
export function surfaceSurvivalFailures(
  moduleId: string,
  surfaces: ForgeDraftSurfaces,
  contributions: Record<string, unknown> | undefined,
): string[] {
  const failures: string[] = []
  const expected = surfaceContributions(moduleId, surfaces)
  for (const name of ['profileTabs', 'widgets', 'boardSurfaces', 'composerPanels'] as const) {
    const emitted = contributions?.[name]
    if (expected[name] === undefined) {
      if (emitted !== undefined) failures.push(`Generated manifest has ${name} the draft never declared`)
      continue
    }
    if (JSON.stringify(emitted) !== JSON.stringify(expected[name])) {
      failures.push(`Generated manifest ${name} does not match the draft-declared ${name}`)
    }
  }
  return failures
}
