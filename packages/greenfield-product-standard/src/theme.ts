import {createHash} from 'node:crypto'
import {ingestError, type IngestDiagnostic} from './diagnostics.js'

/**
 * Server half of `modula.theme.1` (native PR #718,
 * `DownloadedThemeValidator` in ModulaColor.swift). The Swift validator
 * decides on device; this exists so a theme that would fail there can
 * never be ingested, distributed or offered as an install plan. The
 * rules are the same closed contract at both ends: one strict
 * theme.json, semantic tokens only, no code, CSS, fonts, URLs, layout
 * or assets, and every contrast floor checked against every background
 * the shell can compose — shell success/warning/danger and the drawn
 * separator included, so a package cannot swallow a warning.
 * Keep the two validators in step; a vocabulary addition is always a
 * reviewed shell release.
 */
export type ModulaThemeTokens = {
  canvas: string
  surface: string
  elevated: string
  textPrimary: string
  textSecondary: string
  textSecondaryHighContrast: string
  textTertiary: string
}

export type ModulaThemeArtifact = {
  schema: 'modula.theme.1'
  id: string
  version: string
  themeAPI: 1
  name: Record<string, string>
  summary: Record<string, string>
  accent: string
  onAccent: string
  light: ModulaThemeTokens
  dark: ModulaThemeTokens
}

export type ThemeValidation = {
  ok: boolean
  theme?: ModulaThemeArtifact
  sha256: string
  diagnostics: IngestDiagnostic[]
}

export const THEME_SCHEMA = 'modula.theme.1'
export const THEME_API = 1
export const THEME_MAXIMUM_BYTES = 64 * 1024

const TOP_KEYS = ['schema', 'id', 'version', 'themeAPI', 'name', 'summary', 'accent', 'onAccent', 'light', 'dark']
const TOKEN_KEYS = ['canvas', 'surface', 'elevated', 'textPrimary', 'textSecondary', 'textSecondaryHighContrast', 'textTertiary'] as const

class ThemeInvalid extends Error {}

function fail(message: string): never {
  throw new ThemeInvalid(message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sameKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every(key => key in value)
}

function hex(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(value)) fail(`${field} is not an opaque #RRGGBB colour`)
  return (value as string).toUpperCase()
}

/** WCAG relative luminance / contrast for a validated `#RRGGBB`. */
export function themeLuminance(colour: string): number {
  const value = parseInt(colour.slice(1), 16)
  const linear = (channel: number) => {
    const srgb = channel / 255
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear((value >> 16) & 255) + 0.7152 * linear((value >> 8) & 255) + 0.0722 * linear(value & 255)
}

export function themeContrast(first: string, second: string): number {
  const a = themeLuminance(first)
  const b = themeLuminance(second)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

const graphemes = new Intl.Segmenter('en-GB', {granularity: 'grapheme'})

function strings(value: unknown, maximum: number, field: string): Record<string, string> {
  if (!isRecord(value) || !('en-GB' in value) || Object.keys(value).some(key => key !== 'en-GB' && key !== 'ro')) {
    fail(`${field} localisations`)
  }
  for (const entry of Object.values(value as Record<string, unknown>)) {
    if (typeof entry !== 'string') fail(field)
    const trimmed = (entry as string).trim()
    // Swift counts grapheme clusters and rejects CharacterSet
    // .controlCharacters (U+0000-001F, U+007F-009F); match both exactly.
    if (!trimmed || [...graphemes.segment(trimmed)].length > maximum || /[\u0000-\u001F\u007F-\u009F]/.test(entry as string)) fail(field)
  }
  return value as Record<string, string>
}

/**
 * The shell semantics as they actually draw: UIKit
 * systemRed/systemOrange/systemGreen, pinned at their standard values
 * per scheme. Floors are the built-in canvases' own worst cases rounded
 * up (light Paper elevated 1.81/1.79/2.89, dark Dim elevated
 * 5.47/5.38/3.24), so no theme can make a warning harder to see than a
 * built-in canvas. 3:1 in light is unreachable — systemOrange is
 * 2.20:1 on white — so raising it is a shell-wide colour change, not a
 * package rule.
 */
function shellSemantics(dark: boolean): Array<[string, string, number]> {
  return dark
    ? [['success', '#30D158', 5], ['warning', '#FF9F0A', 5], ['danger', '#FF453A', 3]]
    : [['success', '#34C759', 1.8], ['warning', '#FF9500', 1.8], ['danger', '#FF3B30', 2.9]]
}

/** Shell separator as drawn: black 8% in light, white 10% in dark. */
function separatorComposite(background: string, dark: boolean): string {
  const value = parseInt(background.slice(1), 16)
  const ink = dark ? 255 : 0
  const alpha = dark ? 0.10 : 0.08
  return '#' + [16, 8, 0].map(shift => Math.round(ink * alpha + ((value >> shift) & 255) * (1 - alpha))
    .toString(16).padStart(2, '0')).join('').toUpperCase()
}

function mode(value: unknown, dark: boolean, accent: string): ModulaThemeTokens {
  const name = dark ? 'dark' : 'light'
  if (!isRecord(value) || !sameKeys(value, TOKEN_KEYS)) fail(`${name} tokens`)
  const tokens = Object.fromEntries(TOKEN_KEYS.map(key => [key, hex((value as Record<string, unknown>)[key], `${name}.${key}`)])) as unknown as ModulaThemeTokens
  const backgrounds = [tokens.canvas, tokens.surface, tokens.elevated]
  // A light theme is light and a dark theme is dark: forced-scheme
  // leaves and system colours assume it.
  for (const background of backgrounds) {
    const luminance = themeLuminance(background)
    if (dark ? luminance > 0.09 : luminance < 0.35) fail(`${name} background luminance`)
  }
  if (themeContrast(tokens.canvas, tokens.surface) < 1.04 || themeContrast(tokens.surface, tokens.elevated) < 1.04) {
    fail(`${name} surfaces are indistinguishable`)
  }
  const floors: Array<[keyof ModulaThemeTokens, number]> = [
    ['textPrimary', 7], ['textSecondary', 4.5], ['textSecondaryHighContrast', 7], ['textTertiary', 4.5],
  ]
  for (const [field, floor] of floors) {
    for (const background of backgrounds) {
      if (themeContrast(tokens[field], background) < floor) fail(`${name} ${field} contrast`)
    }
  }
  for (const background of backgrounds) {
    if (themeContrast(tokens.textSecondaryHighContrast, background) < themeContrast(tokens.textSecondary, background)) {
      fail(`${name} high contrast is weaker than standard`)
    }
    // Accent 3:1 on every background, elevated included.
    if (themeContrast(accent, background) < 3) fail(`${name} accent contrast`)
    if (themeContrast(separatorComposite(background, dark), background) < 1.15) fail(`${name} shell separator contrast`)
  }
  for (const [field, colour, floor] of shellSemantics(dark)) {
    for (const background of backgrounds) {
      if (themeContrast(colour, background) < floor) fail(`${name} shell ${field} contrast`)
    }
  }
  return tokens
}

export function validateThemeArtifact(
  bytes: string | Buffer,
  expected?: {productId: string; version: string},
): ThemeValidation {
  const data = typeof bytes === 'string' ? Buffer.from(bytes) : bytes
  const sha256 = createHash('sha256').update(data).digest('hex')
  try {
    if (!data.length || data.length > THEME_MAXIMUM_BYTES) fail('package size')
    let parsed: unknown
    try {
      parsed = JSON.parse(data.toString('utf8'))
    } catch {
      fail('not a JSON object')
    }
    if (!isRecord(parsed)) fail('not a JSON object')
    if (!sameKeys(parsed, TOP_KEYS)) fail('unknown or missing fields')
    if (parsed.schema !== THEME_SCHEMA) fail('schema')
    if (parsed.themeAPI !== THEME_API) fail('theme API')
    const id = parsed.id
    if (typeof id !== 'string' || !/^[a-z0-9.-]{3,128}$/.test(id) || !id.includes('.')
      || id.startsWith('.') || id.endsWith('.') || id.includes('..')) fail('id')
    const version = parsed.version
    // ASCII only, exactly the Swift/Node grammar.
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) fail('version')
    const name = strings(parsed.name, 60, 'name')
    const summary = strings(parsed.summary, 200, 'summary')
    const accent = hex(parsed.accent, 'accent')
    const onAccent = hex(parsed.onAccent, 'onAccent')
    const light = mode(parsed.light, false, accent)
    const dark = mode(parsed.dark, true, accent)
    if (themeContrast(onAccent, accent) < 4.5) fail('onAccent contrast')
    if (expected && (id !== expected.productId || version !== expected.version)) {
      fail('theme identity does not match the product release')
    }
    return {
      ok: true,
      sha256,
      diagnostics: [],
      theme: {schema: THEME_SCHEMA, id: id as string, version: version as string, themeAPI: 1, name, summary, accent, onAccent, light, dark},
    }
  } catch (error) {
    if (error instanceof ThemeInvalid) {
      return {ok: false, sha256, diagnostics: [ingestError('MPS-THEME-001', 'theme.json', `Theme artifact is invalid: ${error.message}.`)]}
    }
    throw error
  }
}
