import {createHash} from 'node:crypto'

/**
 * Downloaded React Native contribution frontend: the ONE contract
 * (Andrei, 2026-12-15), as the server validates it.
 *
 * A contribution ships one full Metro plain-JavaScript bundle per
 * platform, React Native runtime included, no host JavaScript
 * externals, registering exactly one host-owned root component,
 * ModulaContributionRoot; web is the separately built react-native-web
 * bundle. There is no factory/externals lane, no Hermes bytecode lane
 * and no renamed declarative lane: one media type per artifact
 * (ios/android native, web react-native-web), and a bundle carrying
 * another platform's type is refused whole.
 *
 * This module is pure validation and consumption. Hashes are
 * integrity metadata a consumer checks against bytes; they are not a
 * signature, and nothing here issues, grants, enrols or publishes
 * anything. Persisting an RN frontend still needs a migration above
 * the fenced tip (greenfield_mps_ingestions.frontend_mode and
 * greenfield_release_frontends CHECK constraints, migrations 054/055,
 * plus the artifact media-type checks), so ingest recognises and
 * validates the mode and then refuses storage by name instead of
 * hitting a database constraint or pretending a row exists.
 *
 * settings.own is host-local (65,536 bytes, 64 keys, deleted on
 * uninstall/account purge). The server stores no RN settings and
 * offers no settings endpoint for it; the limits live here only so
 * every host reads the same numbers.
 */

export const REACT_NATIVE_FRONTEND_MODE = 'react-native' as const
export const REACT_NATIVE_CONTRACT_VERSION = '1.0.0' as const
/** Native (ios/android) full-Metro bundle; never the web artifact. */
export const REACT_NATIVE_BUNDLE_MEDIA_TYPE = 'application/vnd.modula.react-native+javascript' as const
export const REACT_NATIVE_WEB_BUNDLE_MEDIA_TYPE = 'application/vnd.modula.react-native-web+javascript' as const
export const REACT_NATIVE_ROOT_COMPONENT = 'ModulaContributionRoot' as const
export const REACT_NATIVE_RUNTIME_VERSIONS = {
  react: '19.2.3',
  reactNative: '0.87.1',
  reactNativeWeb: '0.22.0',
} as const
export const REACT_NATIVE_PLACEMENTS = ['module', 'tab', 'panel'] as const
export type ReactNativePlacement = (typeof REACT_NATIVE_PLACEMENTS)[number]
export const REACT_NATIVE_PLATFORMS = ['ios', 'android', 'web'] as const
export type ReactNativePlatform = (typeof REACT_NATIVE_PLATFORMS)[number]
/** The one media type each platform bundle must carry. */
export const REACT_NATIVE_BUNDLE_MEDIA_TYPES = {
  ios: REACT_NATIVE_BUNDLE_MEDIA_TYPE,
  android: REACT_NATIVE_BUNDLE_MEDIA_TYPE,
  web: REACT_NATIVE_WEB_BUNDLE_MEDIA_TYPE,
} as const
/** Same bound the iOS host enforces before it writes anything. */
export const REACT_NATIVE_MAX_BUNDLE_BYTES = 12_000_000
export const REACT_NATIVE_SETTINGS_LIMITS = {maxBytes: 65_536, maxKeys: 64, storage: 'host-local'} as const

export type ReactNativePlatformBundle = {
  platform: ReactNativePlatform
  path: string
  mediaType: (typeof REACT_NATIVE_BUNDLE_MEDIA_TYPES)[ReactNativePlatform]
  sha256: string
  sizeBytes: number
}

export type ReactNativeFrontend = {
  contractVersion: typeof REACT_NATIVE_CONTRACT_VERSION
  placement: ReactNativePlacement
  rootComponent: typeof REACT_NATIVE_ROOT_COMPONENT
  bundler: 'metro'
  codeFormat: 'plain-javascript'
  includesReactNativeRuntime: true
  /** Always empty: the host supplies no JavaScript externals. */
  hostJsExternals: []
  runtime: typeof REACT_NATIVE_RUNTIME_VERSIONS
  bundles: ReactNativePlatformBundle[]
}

const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\\)[A-Za-z0-9._/-]+$/
const SHA256 = /^[a-f0-9]{64}$/
const FRONTEND_KEYS = new Set([
  'contractVersion', 'placement', 'rootComponent', 'bundler', 'codeFormat',
  'includesReactNativeRuntime', 'hostJsExternals', 'runtime', 'bundles',
])
const BUNDLE_KEYS = new Set(['platform', 'path', 'mediaType', 'sha256', 'sizeBytes'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validates a `frontend.reactNative` declaration exactly. Unknown
 * keys, a different root, externals, bytecode, unpinned runtime
 * versions, a duplicate platform or an unsafe path all refuse the
 * whole frontend; nothing is dropped or repaired.
 */
export function validateReactNativeFrontend(value: unknown): {frontend: ReactNativeFrontend | null; errors: string[]} {
  const errors: string[] = []
  if (!isRecord(value)) return {frontend: null, errors: ['frontend.reactNative must be an object']}
  for (const key of Object.keys(value)) {
    if (!FRONTEND_KEYS.has(key)) errors.push(`frontend.reactNative has unknown key: ${key}`)
  }
  if (value.contractVersion !== REACT_NATIVE_CONTRACT_VERSION) errors.push(`frontend.reactNative.contractVersion must be ${REACT_NATIVE_CONTRACT_VERSION}`)
  if (!(REACT_NATIVE_PLACEMENTS as readonly string[]).includes(String(value.placement))) {
    errors.push('frontend.reactNative.placement must be module, tab or panel')
  }
  if (value.rootComponent !== REACT_NATIVE_ROOT_COMPONENT) errors.push(`frontend.reactNative.rootComponent must be ${REACT_NATIVE_ROOT_COMPONENT}`)
  if (value.bundler !== 'metro') errors.push('frontend.reactNative.bundler must be metro')
  if (value.codeFormat !== 'plain-javascript') errors.push('frontend.reactNative.codeFormat must be plain-javascript (Hermes bytecode is refused)')
  if (value.includesReactNativeRuntime !== true) errors.push('frontend.reactNative must include the React Native runtime in every bundle')
  if (!Array.isArray(value.hostJsExternals) || value.hostJsExternals.length !== 0) {
    errors.push('frontend.reactNative.hostJsExternals must be empty: the host supplies no JavaScript externals')
  }
  const runtime = isRecord(value.runtime) ? value.runtime : {}
  if (Object.keys(runtime).length !== 3
    || runtime.react !== REACT_NATIVE_RUNTIME_VERSIONS.react
    || runtime.reactNative !== REACT_NATIVE_RUNTIME_VERSIONS.reactNative
    || runtime.reactNativeWeb !== REACT_NATIVE_RUNTIME_VERSIONS.reactNativeWeb) {
    errors.push(`frontend.reactNative.runtime must pin react ${REACT_NATIVE_RUNTIME_VERSIONS.react}, reactNative ${REACT_NATIVE_RUNTIME_VERSIONS.reactNative} and reactNativeWeb ${REACT_NATIVE_RUNTIME_VERSIONS.reactNativeWeb}`)
  }
  const bundles: ReactNativePlatformBundle[] = []
  if (!Array.isArray(value.bundles) || value.bundles.length === 0 || value.bundles.length > REACT_NATIVE_PLATFORMS.length) {
    errors.push('frontend.reactNative.bundles must declare one bundle per platform, at least one platform')
  } else {
    const platforms = new Set<string>()
    const paths = new Set<string>()
    for (const [index, raw] of value.bundles.entries()) {
      if (!isRecord(raw)) { errors.push(`frontend.reactNative.bundles/${index} must be an object`); continue }
      for (const key of Object.keys(raw)) {
        if (!BUNDLE_KEYS.has(key)) errors.push(`frontend.reactNative.bundles/${index} has unknown key: ${key}`)
      }
      const platform = String(raw.platform)
      if (!(REACT_NATIVE_PLATFORMS as readonly string[]).includes(platform)) errors.push(`frontend.reactNative.bundles/${index}.platform must be ios, android or web`)
      else if (platforms.has(platform)) errors.push(`frontend.reactNative.bundles declares ${platform} twice`)
      platforms.add(platform)
      const path = typeof raw.path === 'string' ? raw.path : ''
      if (!SAFE_PATH.test(path) || !path.endsWith('.js')) errors.push(`frontend.reactNative.bundles/${index}.path must be a safe relative .js path`)
      else if (paths.has(path)) errors.push(`frontend.reactNative.bundles declares ${path} twice`)
      paths.add(path)
      const expectedMediaType = (REACT_NATIVE_BUNDLE_MEDIA_TYPES as Record<string, string>)[platform]
      if (!expectedMediaType || raw.mediaType !== expectedMediaType) {
        errors.push(`frontend.reactNative.bundles/${index}.mediaType must be ${expectedMediaType ?? 'the media type for its platform'}`)
      }
      if (typeof raw.sha256 !== 'string' || !SHA256.test(raw.sha256)) errors.push(`frontend.reactNative.bundles/${index}.sha256 must be a lowercase SHA-256`)
      if (!Number.isSafeInteger(raw.sizeBytes) || (raw.sizeBytes as number) < 1 || (raw.sizeBytes as number) > REACT_NATIVE_MAX_BUNDLE_BYTES) {
        errors.push(`frontend.reactNative.bundles/${index}.sizeBytes must be 1..${REACT_NATIVE_MAX_BUNDLE_BYTES}`)
      }
      bundles.push({
        platform: platform as ReactNativePlatform,
        path,
        mediaType: expectedMediaType as ReactNativePlatformBundle['mediaType'],
        sha256: String(raw.sha256),
        sizeBytes: raw.sizeBytes as number,
      })
    }
  }
  if (errors.length) return {frontend: null, errors}
  return {
    frontend: {
      contractVersion: REACT_NATIVE_CONTRACT_VERSION,
      placement: value.placement as ReactNativePlacement,
      rootComponent: REACT_NATIVE_ROOT_COMPONENT,
      bundler: 'metro',
      codeFormat: 'plain-javascript',
      includesReactNativeRuntime: true,
      hostJsExternals: [],
      runtime: REACT_NATIVE_RUNTIME_VERSIONS,
      bundles: [...bundles].sort((a, b) => a.platform < b.platform ? -1 : 1),
    },
    errors,
  }
}

/** UTF-8 text with no NUL and no Hermes bytecode magic
 * (0x1F1903C103BC1FC6, little-endian on disk) — the iOS host rule. */
export function isPlainJavaScript(bytes: Buffer): boolean {
  const hermesMagic = [0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f]
  if (bytes.length >= hermesMagic.length && hermesMagic.every((byte, index) => bytes[index] === byte)) return false
  if (bytes.includes(0)) return false
  try {
    new TextDecoder('utf-8', {fatal: true}).decode(bytes)
    return true
  } catch {
    return false
  }
}

/**
 * Consumes the declared inventory against real package bytes: every
 * declared bundle present, exact size, exact digest, plain
 * JavaScript, and registering the host root. A declaration is never
 * trusted over the bytes, and a mismatch refuses the whole frontend.
 */
export function verifyReactNativeBundleBytes(
  frontend: ReactNativeFrontend,
  file: (path: string) => Buffer | null,
): string[] {
  const errors: string[] = []
  for (const bundle of frontend.bundles) {
    const bytes = file(bundle.path)
    if (!bytes) { errors.push(`React Native ${bundle.platform} bundle ${bundle.path} is missing from the package`); continue }
    if (bytes.length !== bundle.sizeBytes) errors.push(`React Native ${bundle.platform} bundle size does not match its declaration`)
    if (createHash('sha256').update(bytes).digest('hex') !== bundle.sha256) errors.push(`React Native ${bundle.platform} bundle digest does not match its declaration`)
    if (!isPlainJavaScript(bytes)) errors.push(`React Native ${bundle.platform} bundle is not plain JavaScript`)
    else if (!bytes.includes(REACT_NATIVE_ROOT_COMPONENT)) errors.push(`React Native ${bundle.platform} bundle does not register ${REACT_NATIVE_ROOT_COMPONENT}`)
  }
  return errors
}
