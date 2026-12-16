/**
 * Package section for custom profile tabs (DESIGN.md §10.3).
 *
 * Pure, DB-free validation + fork re-pointing for the `assembly.profileTabs`
 * section of a `modula.profile` package document. The profile-packages
 * (assemblies) programme wires `validateProfileTabsSection` into the full
 * package validator; the live tab store (service.ts) uses
 * `resolveForkTargets` semantics when a package is applied.
 *
 * Re-pointing rule (§10.3): a forked/imported tab never keeps the source
 * owner's ids. Collections resolve by name, feeds by title, modules by id
 * (installed + profileTab contribution). Anything unresolvable imports as
 * hidden + `unresolved: true` in its target, with the source id REMOVED.
 */

export const PROFILE_TAB_BUILTIN_KEYS = ['posts', 'media', 'pictures', 'video', 'modules', 'saved'] as const
export type ProfileTabBuiltinKey = (typeof PROFILE_TAB_BUILTIN_KEYS)[number]

export const PROFILE_TAB_KINDS = ['builtin', 'collection', 'module', 'feed', 'link'] as const
export type ProfileTabKind = (typeof PROFILE_TAB_KINDS)[number]

// Twenty custom tabs plus the six built-ins (pictures joined in 188).
export const MAX_PROFILE_TABS_SECTION_ENTRIES = 26
export const PROFILE_TAB_ICON_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const PROFILE_TAB_MODULE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,199}$/

export type ProfileTabTarget = {
  collectionId?: string
  collectionName?: string
  feedId?: string
  feedTitle?: string
  moduleId?: string
  url?: string
  unresolved?: boolean
}

export type ProfileTabSectionEntry = {
  kind: ProfileTabKind
  builtinKey: ProfileTabBuiltinKey | null
  title: string
  icon: string | null
  hidden: boolean
  target: ProfileTabTarget
}

function invalid(message: string): Error {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid(`Unknown field in ${what}: ${key}`)
  }
}

export function cleanProfileTabTitle(raw: unknown, what = 'title'): string {
  const title = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : ''
  if (!title || title.length > 80) throw invalid(`${what} must be between 1 and 80 characters`)
  return title
}

export function cleanProfileTabIcon(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string' || !PROFILE_TAB_ICON_PATTERN.test(raw)) {
    throw invalid('icon must be an SF Symbol style name (lowercase letters, digits, dot, underscore, hyphen)')
  }
  return raw
}

export function assertHttpUrl(raw: unknown, what = 'target.url'): string {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 2048) {
    throw invalid(`${what} must be an http/https URL`)
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw invalid(`${what} must be an http/https URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid(`${what} must be an http/https URL`)
  }
  return raw
}

function cleanTarget(kind: ProfileTabKind, raw: unknown, what: string): ProfileTabTarget {
  if (raw === undefined) raw = {}
  if (!isRecord(raw)) throw invalid(`${what} must be an object`)
  if (kind === 'builtin') {
    rejectUnknownKeys(raw, [], what)
    return {}
  }
  if (kind === 'collection') {
    rejectUnknownKeys(raw, ['collectionId', 'collectionName', 'unresolved'], what)
    const collectionName = cleanProfileTabTitle(raw.collectionName, `${what}.collectionName`)
    const target: ProfileTabTarget = {collectionName}
    if (raw.collectionId !== undefined) {
      if (typeof raw.collectionId !== 'string' || !raw.collectionId) throw invalid(`${what}.collectionId must be a non-empty string`)
      target.collectionId = raw.collectionId
    }
    if (raw.unresolved !== undefined) {
      if (typeof raw.unresolved !== 'boolean') throw invalid(`${what}.unresolved must be boolean`)
      if (raw.unresolved) target.unresolved = true
    }
    return target
  }
  if (kind === 'feed') {
    rejectUnknownKeys(raw, ['feedId', 'feedTitle', 'unresolved'], what)
    const feedTitle = cleanProfileTabTitle(raw.feedTitle, `${what}.feedTitle`)
    const target: ProfileTabTarget = {feedTitle}
    if (raw.feedId !== undefined) {
      if (typeof raw.feedId !== 'string' || !raw.feedId) throw invalid(`${what}.feedId must be a non-empty string`)
      target.feedId = raw.feedId
    }
    if (raw.unresolved !== undefined) {
      if (typeof raw.unresolved !== 'boolean') throw invalid(`${what}.unresolved must be boolean`)
      if (raw.unresolved) target.unresolved = true
    }
    return target
  }
  if (kind === 'module') {
    rejectUnknownKeys(raw, ['moduleId', 'unresolved'], what)
    if (typeof raw.moduleId !== 'string' || !PROFILE_TAB_MODULE_ID_PATTERN.test(raw.moduleId)) {
      throw invalid(`${what}.moduleId must be a module id`)
    }
    const target: ProfileTabTarget = {moduleId: raw.moduleId}
    if (raw.unresolved !== undefined) {
      if (typeof raw.unresolved !== 'boolean') throw invalid(`${what}.unresolved must be boolean`)
      if (raw.unresolved) target.unresolved = true
    }
    return target
  }
  // link
  rejectUnknownKeys(raw, ['url'], what)
  return {url: assertHttpUrl(raw.url, `${what}.url`)}
}

/**
 * Validate + normalise an `assembly.profileTabs` section value.
 * Accepts the raw unknown section; returns canonical entries in order.
 */
export function validateProfileTabsSection(input: unknown): ProfileTabSectionEntry[] {
  if (!Array.isArray(input)) throw invalid('assembly.profileTabs must be an array')
  if (input.length > MAX_PROFILE_TABS_SECTION_ENTRIES) {
    throw invalid(`assembly.profileTabs must contain at most ${MAX_PROFILE_TABS_SECTION_ENTRIES} entries`)
  }
  const seenBuiltins = new Set<string>()
  return input.map((raw, index) => {
    const what = `assembly.profileTabs[${index}]`
    if (!isRecord(raw)) throw invalid(`${what} must be an object`)
    rejectUnknownKeys(raw, ['kind', 'builtinKey', 'title', 'icon', 'hidden', 'target'], what)
    const kind = raw.kind
    if (typeof kind !== 'string' || !(PROFILE_TAB_KINDS as readonly string[]).includes(kind)) {
      throw invalid(`${what}.kind must be one of ${PROFILE_TAB_KINDS.join(', ')}`)
    }
    let builtinKey: ProfileTabBuiltinKey | null = null
    if (kind === 'builtin') {
      if (typeof raw.builtinKey !== 'string' || !(PROFILE_TAB_BUILTIN_KEYS as readonly string[]).includes(raw.builtinKey)) {
        throw invalid(`${what}.builtinKey must be one of ${PROFILE_TAB_BUILTIN_KEYS.join(', ')}`)
      }
      builtinKey = raw.builtinKey as ProfileTabBuiltinKey
      if (seenBuiltins.has(builtinKey)) throw invalid(`Duplicate builtin profile tab: ${builtinKey}`)
      seenBuiltins.add(builtinKey)
    } else if (raw.builtinKey !== undefined && raw.builtinKey !== null) {
      throw invalid(`${what}.builtinKey is only allowed for builtin tabs`)
    }
    if (raw.hidden !== undefined && typeof raw.hidden !== 'boolean') {
      throw invalid(`${what}.hidden must be boolean`)
    }
    return {
      kind: kind as ProfileTabKind,
      builtinKey,
      title: cleanProfileTabTitle(raw.title, `${what}.title`),
      icon: cleanProfileTabIcon(raw.icon),
      hidden: raw.hidden === true,
      target: cleanTarget(kind as ProfileTabKind, raw.target, `${what}.target`),
    }
  })
}

export type ForkTargetResolver = {
  collectionByName: (name: string) => Promise<{id: string; name: string} | null>
  feedByTitle: (title: string) => Promise<{id: string; title: string} | null>
  /** True iff the importing account has the module installed AND it declares a profileTab contribution. */
  moduleInstalledWithProfileTab: (moduleId: string) => Promise<boolean>
}

/**
 * Re-point validated section entries at the importer's own content
 * (DESIGN.md §10.3). Built-ins and links carry verbatim. Unresolvable
 * collection/feed/module targets come back hidden with `unresolved: true`
 * and WITHOUT the source owner's id.
 */
export async function resolveForkTargets(
  tabs: ProfileTabSectionEntry[],
  resolver: ForkTargetResolver,
): Promise<ProfileTabSectionEntry[]> {
  const resolved: ProfileTabSectionEntry[] = []
  for (const tab of tabs) {
    if (tab.kind === 'collection') {
      const found = tab.target.collectionName ? await resolver.collectionByName(tab.target.collectionName) : null
      if (found) {
        resolved.push({...tab, target: {collectionId: found.id, collectionName: found.name}})
      } else {
        resolved.push({...tab, hidden: true, target: {collectionName: tab.target.collectionName, unresolved: true}})
      }
      continue
    }
    if (tab.kind === 'feed') {
      const found = tab.target.feedTitle ? await resolver.feedByTitle(tab.target.feedTitle) : null
      if (found) {
        resolved.push({...tab, target: {feedId: found.id, feedTitle: found.title}})
      } else {
        resolved.push({...tab, hidden: true, target: {feedTitle: tab.target.feedTitle, unresolved: true}})
      }
      continue
    }
    if (tab.kind === 'module') {
      const ok = tab.target.moduleId ? await resolver.moduleInstalledWithProfileTab(tab.target.moduleId) : false
      if (ok) {
        resolved.push({...tab, target: {moduleId: tab.target.moduleId}})
      } else {
        resolved.push({...tab, hidden: true, target: {moduleId: tab.target.moduleId, unresolved: true}})
      }
      continue
    }
    resolved.push({...tab, target: {...tab.target}})
  }
  return resolved
}
