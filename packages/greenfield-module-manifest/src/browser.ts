/**
 * Browser-extension declaration (Standard 2.1).
 *
 * A browser extension is declared in the module manifest under a top-level
 * `browser` section, and (for Forge-generated modules) as a
 * `browserExtensions` contribution entry carrying the same declaration
 * fields. The native in-app browser decodes the projection of this section
 * (see services/greenfield-api/src/extensions/browser-extensions.ts): the
 * server validates what the native will decode, so a manifest that passes
 * here cannot fail the native decoder for a missing `matches` field or an
 * oversized rule set.
 *
 * Safety invariants (design §3.5): no arbitrary code, ever — block rules are
 * WKContentRuleList JSON (data compiled by the OS, never executed), CSS goes
 * through the fixed native template, and no JavaScript content scripts exist
 * in v1. The server is the first enforcement layer: executable-looking
 * content is refused here, before it can reach a catalogue row.
 *
 * This module is the single source of truth for the §3.1 rules. The live
 * registry validator (validation.ts), the Forge draft parser
 * (services/greenfield-api/src/forge/codegen.ts) and the API-side
 * standalone validator (services/greenfield-api/src/extensions/
 * manifest-validator.ts) all delegate to
 * `validateBrowserExtensionDeclaration` instead of re-implementing them.
 */

export type GreenfieldBrowserExtensionPageActionKind = 'open_url' | 'share_to_modula'

export type GreenfieldBrowserExtensionPageAction = {
  id: string
  title: string
  symbol?: string
  kind: GreenfieldBrowserExtensionPageActionKind
  /** open_url only; https template with {url} / {host} / {title} placeholders. */
  urlTemplate?: string
}

export type GreenfieldBrowserExtensionReaderFont = 'serif' | 'sans' | 'rounded'

export type GreenfieldBrowserExtensionReaderTweaks = {
  hideImages?: boolean
  font?: GreenfieldBrowserExtensionReaderFont
}

export type GreenfieldBrowserExtensionDeclaration = {
  /** REQUIRED host patterns: `*`, a bare host, or `*.host`. Lowercase. */
  matches: string[]
  /** WKContentRuleList JSON: array of {trigger, action}. Data only, never executed. */
  blockRules?: unknown[]
  /** Plain CSS for the fixed native template. */
  css?: string
  pageActions?: GreenfieldBrowserExtensionPageAction[]
  reader?: GreenfieldBrowserExtensionReaderTweaks
  publisherName?: string
  summary?: string
}

/** Server-side limits (design §3.1 + §3.5.5). */
export const BROWSER_EXTENSION_MAX_MATCHES = 200
export const BROWSER_EXTENSION_MAX_MATCH_LENGTH = 253
export const BROWSER_EXTENSION_MAX_BLOCK_RULES = 5000
export const BROWSER_EXTENSION_MAX_CSS_BYTES = 64000
export const BROWSER_EXTENSION_MAX_PAGE_ACTIONS = 4
export const BROWSER_EXTENSION_MAX_PAGE_ACTION_ID_LENGTH = 80
export const BROWSER_EXTENSION_MAX_PUBLISHER_NAME_LENGTH = 120
export const BROWSER_EXTENSION_MAX_SUMMARY_LENGTH = 500
export const BROWSER_EXTENSION_MAX_SYMBOL_LENGTH = 40

export const BROWSER_EXTENSION_DECLARATION_FIELDS = [
  'matches',
  'blockRules',
  'css',
  'pageActions',
  'reader',
  'publisherName',
  'summary',
] as const

/**
 * Fields of a `browserExtensions` contribution entry: the base contribution
 * fields (id/title/description/platforms/enabledByDefault) plus the
 * extension identity and the browser declaration fields. publisherName /
 * summary are module-level and live on the top-level `browser` section,
 * not on an entry.
 */
export const BROWSER_EXTENSION_CONTRIBUTION_FIELDS = [
  'id',
  'title',
  'description',
  'platforms',
  'enabledByDefault',
  'extensionId',
  'matches',
  'blockRules',
  'css',
  'pageActions',
  'reader',
] as const

const BROWSER_MATCH_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/
const BROWSER_SLUG_PATTERN = /^[a-z][a-z0-9-]*$/
const BROWSER_READER_FONTS = new Set(['serif', 'sans', 'rounded'])
const BROWSER_URL_PLACEHOLDERS = new Set(['url', 'host', 'title'])
/** Substrings that mark executable-looking content (defence in depth). */
const BROWSER_FORBIDDEN_SUBSTRINGS = ['javascript:', 'eval(', 'new Function']

function containsForbidden(value: unknown): boolean {
  if (typeof value === 'string') {
    const lowered = value.toLowerCase()
    return BROWSER_FORBIDDEN_SUBSTRINGS.some(fragment => lowered.includes(fragment.toLowerCase()))
  }
  if (Array.isArray(value)) return value.some(entry => containsForbidden(entry))
  if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>).some(entry => containsForbidden(entry))
  return false
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validates a `browser` section value (or the browser-declaration fields of
 * a `browserExtensions` contribution entry, passed as a picked object).
 * `value === undefined` is valid (the section is optional); anything else
 * must be an object whose fields satisfy the §3.1 rules. Issues are
 * reported through `add`, mirroring the manifest validator's style, so
 * callers choose whether to collect or throw.
 */
export function validateBrowserExtensionDeclaration(
  value: unknown,
  path: string,
  add: (path: string, code: string, message: string) => void,
): void {
  if (value === undefined) return
  if (!isPlainObject(value)) {
    add(path, 'INVALID_BROWSER_EXTENSION', 'Browser extension declaration must be an object')
    return
  }
  for (const key of Object.keys(value)) {
    if (!(BROWSER_EXTENSION_DECLARATION_FIELDS as readonly string[]).includes(key)) {
      add(`${path}.${key}`, 'UNKNOWN_BROWSER_FIELD', `Unknown browser extension field ${key}`)
    }
  }

  // matches: REQUIRED, 1..N host patterns. A pattern is `*`, a bare host,
  // or `*.host` — lowercase, no scheme, path or port. Uppercase is rejected
  // (fail closed: the native contract is lowercase host patterns; the
  // projection lowercases defensively, but a publisher must declare them
  // lowercase).
  if (!Array.isArray(value.matches) || value.matches.length < 1 || value.matches.length > BROWSER_EXTENSION_MAX_MATCHES) {
    add(`${path}.matches`, 'INVALID_BROWSER_MATCHES', `Browser matches must be 1..${BROWSER_EXTENSION_MAX_MATCHES} host patterns`)
  } else {
    value.matches.forEach((match, index) => {
      if (typeof match !== 'string' || match.length < 1 || match.length > BROWSER_EXTENSION_MAX_MATCH_LENGTH) {
        add(`${path}.matches[${index}]`, 'INVALID_BROWSER_MATCH', 'Browser match must be a host pattern of at most 253 characters')
        return
      }
      if (match !== match.toLowerCase()) {
        add(`${path}.matches[${index}]`, 'INVALID_BROWSER_MATCH', 'Browser match must be lowercase')
        return
      }
      if (match.includes('://') || match.includes('/') || match.includes(':')) {
        add(`${path}.matches[${index}]`, 'INVALID_BROWSER_MATCH', 'Browser match must be a host pattern, not a URL (no scheme, path or port)')
        return
      }
      if (match !== '*' && !BROWSER_MATCH_PATTERN.test(match)) {
        add(`${path}.matches[${index}]`, 'INVALID_BROWSER_MATCH', 'Browser match must be `*`, a bare host, or `*.host`')
      }
    })
  }

  // blockRules: WKContentRuleList JSON, data only. Each rule is a
  // {trigger, action} object whose trigger carries url-filter; any rule
  // whose JSON contains executable-looking content is refused outright.
  if (value.blockRules !== undefined) {
    if (!Array.isArray(value.blockRules) || value.blockRules.length > BROWSER_EXTENSION_MAX_BLOCK_RULES) {
      add(`${path}.blockRules`, 'INVALID_BROWSER_BLOCK_RULES', `Browser blockRules must be an array of at most ${BROWSER_EXTENSION_MAX_BLOCK_RULES} rules`)
    } else {
      value.blockRules.forEach((rule, index) => {
        const rulePath = `${path}.blockRules[${index}]`
        if (!isPlainObject(rule)) {
          add(rulePath, 'INVALID_BROWSER_BLOCK_RULE', 'Browser block rule must be an object')
          return
        }
        if (!isPlainObject(rule.trigger) || typeof rule.trigger['url-filter'] !== 'string' || rule.trigger['url-filter'].length === 0) {
          add(`${rulePath}.trigger`, 'INVALID_BROWSER_BLOCK_RULE', 'Browser block rule trigger must carry a url-filter string')
        }
        if (!('action' in rule) || !isPlainObject(rule.action)) {
          add(`${rulePath}.action`, 'INVALID_BROWSER_BLOCK_RULE', 'Browser block rule must carry an action object')
        }
        if (containsForbidden(rule)) {
          add(rulePath, 'INVALID_BROWSER_BLOCK_RULE', 'Browser block rule must not contain executable content (javascript:, eval(, new Function)')
        }
      })
    }
  }

  // css: plain CSS for the fixed native template. The template is the
  // second layer; the server is the first.
  if (value.css !== undefined) {
    if (typeof value.css !== 'string') {
      add(`${path}.css`, 'INVALID_BROWSER_CSS', 'Browser css must be a string')
    } else {
      const css = value.css
      if (Buffer.byteLength(css, 'utf8') > BROWSER_EXTENSION_MAX_CSS_BYTES) {
        add(`${path}.css`, 'INVALID_BROWSER_CSS', `Browser css must be at most ${BROWSER_EXTENSION_MAX_CSS_BYTES} UTF-8 bytes`)
      } else if (['<script', '</style', 'expression(', 'javascript:'].some(fragment => css.toLowerCase().includes(fragment))) {
        add(`${path}.css`, 'INVALID_BROWSER_CSS', 'Browser css must not contain <script, </style, expression( or javascript:')
      }
    }
  }

  // pageActions: at most 4. open_url requires an https urlTemplate with
  // only {url} / {host} / {title} placeholders; share_to_modula takes none.
  if (value.pageActions !== undefined) {
    if (!Array.isArray(value.pageActions) || value.pageActions.length > BROWSER_EXTENSION_MAX_PAGE_ACTIONS) {
      add(`${path}.pageActions`, 'INVALID_BROWSER_PAGE_ACTIONS', `Browser pageActions must be an array of at most ${BROWSER_EXTENSION_MAX_PAGE_ACTIONS} actions`)
    } else {
      value.pageActions.forEach((action, index) => {
        const actionPath = `${path}.pageActions[${index}]`
        if (!isPlainObject(action)) {
          add(actionPath, 'INVALID_BROWSER_PAGE_ACTION', 'Browser page action must be an object')
          return
        }
        for (const key of Object.keys(action)) {
          if (!['id', 'title', 'symbol', 'kind', 'urlTemplate'].includes(key)) {
            add(`${actionPath}.${key}`, 'UNKNOWN_BROWSER_FIELD', `Unknown browser page action field ${key}`)
          }
        }
        if (typeof action.id !== 'string' || action.id.length > BROWSER_EXTENSION_MAX_PAGE_ACTION_ID_LENGTH || !BROWSER_SLUG_PATTERN.test(action.id)) {
          add(`${actionPath}.id`, 'INVALID_BROWSER_PAGE_ACTION_ID', 'Browser page action id must be a lowercase slug (a-z, 0-9, hyphens), at most 80 characters')
        }
        if (typeof action.title !== 'string' || action.title.length < 1 || action.title.length > 120) {
          add(`${actionPath}.title`, 'INVALID_BROWSER_PAGE_ACTION_TITLE', 'Browser page action title must be 1..120 characters')
        }
        if (action.symbol !== undefined && (typeof action.symbol !== 'string' || action.symbol.length > BROWSER_EXTENSION_MAX_SYMBOL_LENGTH)) {
          add(`${actionPath}.symbol`, 'INVALID_BROWSER_PAGE_ACTION_SYMBOL', `Browser page action symbol must be at most ${BROWSER_EXTENSION_MAX_SYMBOL_LENGTH} characters`)
        }
        if (action.kind !== 'open_url' && action.kind !== 'share_to_modula') {
          add(`${actionPath}.kind`, 'INVALID_BROWSER_PAGE_ACTION_KIND', 'Browser page action kind must be open_url or share_to_modula')
          return
        }
        if (action.kind === 'open_url') {
          validateUrlTemplate(action.urlTemplate, `${actionPath}.urlTemplate`, add)
        } else if (action.urlTemplate !== undefined) {
          add(`${actionPath}.urlTemplate`, 'INVALID_BROWSER_PAGE_ACTION_TEMPLATE', 'Browser page action urlTemplate is only valid for open_url actions')
        }
      })
    }
  }

  // reader: hideImages is a boolean; font is one of serif | sans | rounded.
  if (value.reader !== undefined) {
    if (!isPlainObject(value.reader)) {
      add(`${path}.reader`, 'INVALID_BROWSER_READER', 'Browser reader must be an object')
    } else {
      for (const key of Object.keys(value.reader)) {
        if (!['hideImages', 'font'].includes(key)) {
          add(`${path}.reader.${key}`, 'UNKNOWN_BROWSER_FIELD', `Unknown browser reader field ${key}`)
        }
      }
      if (value.reader.hideImages !== undefined && typeof value.reader.hideImages !== 'boolean') {
        add(`${path}.reader.hideImages`, 'INVALID_BROWSER_READER', 'Browser reader hideImages must be a boolean')
      }
      if (value.reader.font !== undefined && (typeof value.reader.font !== 'string' || !BROWSER_READER_FONTS.has(value.reader.font))) {
        add(`${path}.reader.font`, 'INVALID_BROWSER_READER_FONT', 'Browser reader font must be serif, sans or rounded')
      }
    }
  }

  if (value.publisherName !== undefined && (typeof value.publisherName !== 'string' || value.publisherName.length > BROWSER_EXTENSION_MAX_PUBLISHER_NAME_LENGTH)) {
    add(`${path}.publisherName`, 'INVALID_BROWSER_PUBLISHER_NAME', `Browser publisherName must be at most ${BROWSER_EXTENSION_MAX_PUBLISHER_NAME_LENGTH} characters`)
  }
  if (value.summary !== undefined && (typeof value.summary !== 'string' || value.summary.length > BROWSER_EXTENSION_MAX_SUMMARY_LENGTH)) {
    add(`${path}.summary`, 'INVALID_BROWSER_SUMMARY', `Browser summary must be at most ${BROWSER_EXTENSION_MAX_SUMMARY_LENGTH} characters`)
  }
}

function validateUrlTemplate(
  template: unknown,
  path: string,
  add: (path: string, code: string, message: string) => void,
): void {
  if (typeof template !== 'string' || template.length === 0) {
    add(path, 'INVALID_BROWSER_PAGE_ACTION_TEMPLATE', 'Browser page action urlTemplate is required for open_url actions')
    return
  }
  // Only {url}, {host}, {title} placeholders are allowed; anything else
  // fails closed rather than leaking an unsubstituted token into a URL.
  const placeholders = [...template.matchAll(/\{([^}]*)\}/g)].map(match => match[1] ?? '')
  for (const placeholder of placeholders) {
    if (!BROWSER_URL_PLACEHOLDERS.has(placeholder)) {
      add(path, 'INVALID_BROWSER_PAGE_ACTION_TEMPLATE', `Browser page action urlTemplate allows only {url}, {host} and {title} placeholders, got {${placeholder}}`)
      return
    }
  }
  // Validate the template as a URL with the placeholders substituted by
  // dummy values: scheme must be https and a host must be present.
  const substituted = template.replaceAll('{url}', 'https://example.com/path').replaceAll('{host}', 'example.com').replaceAll('{title}', 'title')
  let parsed: URL
  try {
    parsed = new URL(substituted)
  } catch {
    add(path, 'INVALID_BROWSER_PAGE_ACTION_TEMPLATE', 'Browser page action urlTemplate must parse as a URL')
    return
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    add(path, 'INVALID_BROWSER_PAGE_ACTION_TEMPLATE', 'Browser page action urlTemplate must be an https URL with a host')
  }
}
