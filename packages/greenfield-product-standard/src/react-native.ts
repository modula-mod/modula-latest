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
 * The wire shape is MPS #19's frontend.reactNative exactly
 * (contractVersion, kind, entry, bundles{ios,android,web}, assets,
 * files, versions, capabilities, collections, allowedImports, network,
 * nativeCode) — all three platforms, bundles under
 * frontend/react-native/bundles/, an exact sorted inventory. There is
 * no second server shape: the retired placement/bundles[] declaration
 * is refused as unknown keys. Validation returns the existing
 * normalised internal projection (placement plus sorted bundles) so
 * ingest, descriptor and sync consumers do not change; the full MPS
 * block stays in the raw manifest. This function sees only the block,
 * so root-manifest agreement (declared capabilities/collections,
 * contributions, bundle-set provenance) and the reviewed-source scan
 * remain the MPS validator's packaging gate — storage is refused
 * below regardless, so nothing here admits a bundle to the registry.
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
/** The one bridge wire MPS #19 and every host speak; bridge v1 is
 * additive on it, another version is a different contract. */
export const REACT_NATIVE_BRIDGE_VERSION = '0.1.0' as const
export const REACT_NATIVE_ROOT = 'frontend/react-native' as const
/** Metro's own development marker, exactly as MPS #19 and the iOS host
 * check it: only the first 1,024 bytes are searched, so a production
 * bundle cannot trip this on a later string literal. Honest limit:
 * this refuses real Metro development bundles; it does not prove an
 * arbitrary file is a production Metro bundle. */
export const REACT_NATIVE_DEVELOPMENT_MARKER =
  '__BUNDLE_START_TIME__=globalThis.nativePerformanceNow?nativePerformanceNow():Date.now(),__DEV__=true,' as const
export function isReactNativeDevelopmentBundle(bytes: Buffer): boolean {
  return bytes.subarray(0, 1_024).includes(REACT_NATIVE_DEVELOPMENT_MARKER)
}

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

/** MPS safePath: no dot-dot anywhere, no leading slash or backslash,
 * plain relative segments, 1-240 characters. */
const SAFE_PATH = /^(?!.*\.\.)(?!\/)(?!\\)[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/
const SHA256 = /^[a-f0-9]{64}$/
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const SEMVER_RANGE = /^[\^~>=<0-9A-Za-z.|-]+$/
const CAPABILITY = /^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9-]*)+@[1-9][0-9]*$/
const ALLOWED_IMPORTS = ['react', 'react/jsx-runtime', 'react-native', '@modula/module-sdk'] as const
const MAX_ASSET_BYTES = 5_242_880
const MAX_SOURCE_BYTES = 1_048_576
const MAX_FILES = 256
const NATIVE_EXTENSIONS = new Set([
  '.a', '.app', '.c', '.cc', '.cpp', '.dll', '.dylib', '.exe', '.framework',
  '.h', '.ipa', '.jar', '.java', '.kt', '.m', '.mm', '.node', '.o', '.so',
  '.swift', '.wasm',
])
const ASSET_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.json', '.ttf', '.otf', '.woff2'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function exactKeys(errors: string[], at: string, value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) errors.push(`${at} has unknown key: ${key}`)
  }
  for (const key of required) if (!(key in value)) errors.push(`${at}.${key} is required`)
}
function safePath(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 240 && SAFE_PATH.test(value)
}
function extension(path: string): string {
  const dot = path.lastIndexOf('.')
  return dot > path.lastIndexOf('/') ? path.slice(dot) : ''
}
type FileMeta = {path: string; sha256: string; sizeBytes: number}
function fileMeta(errors: string[], at: string, raw: Record<string, unknown>, minBytes: number, maxBytes: number): FileMeta {
  const path = typeof raw.path === 'string' ? raw.path : ''
  if (!safePath(raw.path)) errors.push(`${at}.path must be an MPS safe relative path`)
  if (typeof raw.sha256 !== 'string' || !SHA256.test(raw.sha256)) errors.push(`${at}.sha256 must be a lowercase SHA-256`)
  if (!Number.isSafeInteger(raw.sizeBytes) || (raw.sizeBytes as number) < minBytes || (raw.sizeBytes as number) > maxBytes) {
    errors.push(`${at}.sizeBytes must be ${minBytes}..${maxBytes}`)
  }
  return {path, sha256: typeof raw.sha256 === 'string' ? raw.sha256 : '', sizeBytes: raw.sizeBytes as number}
}
function stringList(errors: string[], at: string, value: unknown, maxItems: number, valid: (item: string) => boolean, rule: string): string[] {
  if (!Array.isArray(value) || value.length > maxItems) {
    errors.push(`${at} must be an array of at most ${maxItems} items`)
    return []
  }
  const items = value.filter((item): item is string => typeof item === 'string')
  if (items.length !== value.length || items.some(item => !valid(item))) errors.push(`${at} items must be ${rule}`)
  if (new Set(items).size !== items.length) errors.push(`${at} items must be unique`)
  return items
}

/**
 * Validates an MPS #19 `frontend.reactNative` block exactly and
 * projects it to the normalised internal type. Unknown or missing
 * keys, a missing platform, a different root, unpinned versions,
 * another bridge, network or native code, an import outside the
 * closed allowlist, or an inventory that does not agree with the
 * bundles, entries and assets all refuse the whole frontend; nothing
 * is dropped or repaired.
 */
export function validateReactNativeFrontend(value: unknown): {frontend: ReactNativeFrontend | null; errors: string[]} {
  const errors: string[] = []
  if (!isRecord(value)) return {frontend: null, errors: ['frontend.reactNative must be an object']}
  const at = 'frontend.reactNative'
  exactKeys(errors, at, value, [
    'contractVersion', 'kind', 'entry', 'bundles', 'assets', 'files', 'versions',
    'capabilities', 'collections', 'allowedImports', 'network', 'nativeCode',
  ])
  if (value.contractVersion !== REACT_NATIVE_CONTRACT_VERSION) errors.push(`${at}.contractVersion must be ${REACT_NATIVE_CONTRACT_VERSION}`)
  if (!(REACT_NATIVE_PLACEMENTS as readonly string[]).includes(String(value.kind))) {
    errors.push(`${at}.kind must be module, tab or panel`)
  }
  if (value.network !== 'none' || value.nativeCode !== 'none') {
    errors.push(`${at} must declare network and nativeCode as none; the host bridge is the only data plane`)
  }

  // Exact inventory first: bundles, entries and assets are checked
  // against it, never trusted on their own declaration.
  const files: FileMeta[] = []
  if (!Array.isArray(value.files) || value.files.length < 1 || value.files.length > MAX_FILES) {
    errors.push(`${at}.files must name 1-${MAX_FILES} files`)
  } else {
    for (const [index, raw] of value.files.entries()) {
      if (!isRecord(raw)) { errors.push(`${at}.files/${index} must be an object`); continue }
      exactKeys(errors, `${at}.files/${index}`, raw, ['path', 'sha256', 'sizeBytes'])
      const meta = fileMeta(errors, `${at}.files/${index}`, raw, 0, REACT_NATIVE_MAX_BUNDLE_BYTES)
      if (!meta.path.startsWith(`${REACT_NATIVE_ROOT}/`)) errors.push(`${at}.files/${index}.path must live under ${REACT_NATIVE_ROOT}/`)
      if (NATIVE_EXTENSIONS.has(extension(meta.path).toLowerCase()) || /(^|\/)(ios|android|Pods|node_modules)(\/|$)/.test(meta.path)) {
        errors.push(`${at}.files/${index}.path names native code, a native project or a vendored dependency`)
      }
      files.push(meta)
    }
    const paths = files.map(file => file.path)
    if (new Set(paths).size !== paths.length) errors.push(`${at}.files paths must be unique`)
    if (JSON.stringify(paths) !== JSON.stringify([...paths].sort())) errors.push(`${at}.files must be sorted by path so builds are reproducible`)
  }
  const member = (path: string) => files.find(file => file.path === path)
  const agrees = (meta: FileMeta) => member(meta.path)?.sha256 === meta.sha256 && member(meta.path)?.sizeBytes === meta.sizeBytes

  const entry = isRecord(value.entry) ? value.entry : {}
  if (!isRecord(value.entry)) errors.push(`${at}.entry must be an object`)
  exactKeys(errors, `${at}.entry`, entry, ['native', 'web', 'rootComponent'])
  if (entry.rootComponent !== REACT_NATIVE_ROOT_COMPONENT) errors.push(`${at}.entry.rootComponent must be ${REACT_NATIVE_ROOT_COMPONENT}`)
  for (const key of ['native', 'web'] as const) {
    const path = entry[key]
    if (!safePath(path) || !path.startsWith(`${REACT_NATIVE_ROOT}/src/`) || !member(path)) {
      errors.push(`${at}.entry.${key} must be an inventoried file under ${REACT_NATIVE_ROOT}/src/`)
    }
  }

  // All three platforms, always: a package a host cannot mount on one
  // platform is not a smaller package, it is a different contract.
  const bundles: ReactNativePlatformBundle[] = []
  const bundlePaths = new Set<string>()
  const rawBundles = isRecord(value.bundles) ? value.bundles : {}
  if (!isRecord(value.bundles)) errors.push(`${at}.bundles must be an object naming ios, android and web`)
  exactKeys(errors, `${at}.bundles`, rawBundles, REACT_NATIVE_PLATFORMS)
  for (const platform of REACT_NATIVE_PLATFORMS) {
    const raw = rawBundles[platform]
    if (!isRecord(raw)) { errors.push(`${at}.bundles.${platform} must be an object`); continue }
    exactKeys(errors, `${at}.bundles.${platform}`, raw, ['path', 'sha256', 'sizeBytes', 'mediaType'])
    const meta = fileMeta(errors, `${at}.bundles.${platform}`, raw, 1, REACT_NATIVE_MAX_BUNDLE_BYTES)
    if (!meta.path.startsWith(`${REACT_NATIVE_ROOT}/bundles/`)) errors.push(`${at}.bundles.${platform}.path must live under ${REACT_NATIVE_ROOT}/bundles/`)
    if (bundlePaths.has(meta.path)) errors.push(`${at}.bundles declares ${meta.path} twice`)
    bundlePaths.add(meta.path)
    if (!agrees(meta)) errors.push(`${at}.bundles.${platform} must be an inventory member with agreeing sha256 and sizeBytes`)
    if (raw.mediaType !== REACT_NATIVE_BUNDLE_MEDIA_TYPES[platform]) {
      errors.push(`${at}.bundles.${platform}.mediaType must be ${REACT_NATIVE_BUNDLE_MEDIA_TYPES[platform]}`)
    }
    bundles.push({platform, ...meta, mediaType: REACT_NATIVE_BUNDLE_MEDIA_TYPES[platform]})
  }

  const assetPaths = new Set<string>()
  if (!Array.isArray(value.assets) || value.assets.length > 128) {
    errors.push(`${at}.assets must be an array of at most 128 items`)
  } else {
    for (const [index, raw] of value.assets.entries()) {
      if (!isRecord(raw)) { errors.push(`${at}.assets/${index} must be an object`); continue }
      exactKeys(errors, `${at}.assets/${index}`, raw, ['path', 'sha256', 'sizeBytes', 'mediaType'])
      const meta = fileMeta(errors, `${at}.assets/${index}`, raw, 0, MAX_ASSET_BYTES)
      if (!meta.path.startsWith(`${REACT_NATIVE_ROOT}/assets/`) || !ASSET_EXTENSIONS.has(extension(meta.path).toLowerCase())) {
        errors.push(`${at}.assets/${index}.path must be an asset file under ${REACT_NATIVE_ROOT}/assets/`)
      }
      if (assetPaths.has(meta.path)) errors.push(`${at}.assets declares ${meta.path} twice`)
      assetPaths.add(meta.path)
      if (!agrees(meta)) errors.push(`${at}.assets/${index} must be an inventory member with agreeing sha256 and sizeBytes`)
      if (typeof raw.mediaType !== 'string' || raw.mediaType.length < 3 || raw.mediaType.length > 128) {
        errors.push(`${at}.assets/${index}.mediaType must be a media type string`)
      }
    }
  }
  for (const file of files) {
    const isSource = file.path.startsWith(`${REACT_NATIVE_ROOT}/src/`)
    if (!bundlePaths.has(file.path) && !assetPaths.has(file.path) && !isSource && file.path !== `${REACT_NATIVE_ROOT}/build.json`) {
      errors.push(`${at}.files holds ${file.path}: the package is only src/, assets/, bundles/ and build.json`)
    }
    if (isSource && !['.ts', '.tsx'].includes(extension(file.path))) errors.push(`${at}.files source ${file.path} must be .ts/.tsx`)
    if (isSource && file.sizeBytes > MAX_SOURCE_BYTES) errors.push(`${at}.files source ${file.path} exceeds ${MAX_SOURCE_BYTES} bytes`)
  }

  const allowedImports = stringList(errors, `${at}.allowedImports`, value.allowedImports, 4,
    item => (ALLOWED_IMPORTS as readonly string[]).includes(item), 'in the closed RN import allowlist')
  const versions = isRecord(value.versions) ? value.versions : {}
  if (!isRecord(value.versions)) errors.push(`${at}.versions must be an object`)
  exactKeys(errors, `${at}.versions`, versions,
    ['host', 'bridge', 'react', 'reactNative', 'reactNativeWeb', 'bundlers'], ['moduleSdk'])
  if (typeof versions.host !== 'string' || versions.host.length < 1 || versions.host.length > 64
    || !SEMVER_RANGE.test(versions.host) || /latest|\*/.test(versions.host)) {
    errors.push(`${at}.versions.host must be a bounded range, never latest or *`)
  }
  if (versions.bridge !== REACT_NATIVE_BRIDGE_VERSION) errors.push(`${at}.versions.bridge must be ${REACT_NATIVE_BRIDGE_VERSION}: no host speaks another`)
  for (const key of ['react', 'reactNative', 'reactNativeWeb'] as const) {
    if (versions[key] !== REACT_NATIVE_RUNTIME_VERSIONS[key]) {
      errors.push(`${at}.versions.${key} must be ${REACT_NATIVE_RUNTIME_VERSIONS[key]} for contract ${REACT_NATIVE_CONTRACT_VERSION}`)
    }
  }
  if (versions.moduleSdk !== undefined && (typeof versions.moduleSdk !== 'string' || !SEMVER.test(versions.moduleSdk))) {
    errors.push(`${at}.versions.moduleSdk must be an exact version`)
  }
  if (allowedImports.includes('@modula/module-sdk') && versions.moduleSdk === undefined) {
    errors.push(`${at}.versions.moduleSdk is required when the SDK is imported`)
  }
  const bundlers = isRecord(versions.bundlers) ? versions.bundlers : {}
  if (!isRecord(versions.bundlers)) errors.push(`${at}.versions.bundlers must be an object`)
  exactKeys(errors, `${at}.versions.bundlers`, bundlers, ['native', 'web'])
  for (const key of ['native', 'web'] as const) {
    const bundler = isRecord(bundlers[key]) ? bundlers[key] : {}
    if (!isRecord(bundlers[key])) errors.push(`${at}.versions.bundlers.${key} must be an object`)
    exactKeys(errors, `${at}.versions.bundlers.${key}`, bundler, ['name', 'version'])
    if (key === 'native' && bundler.name !== 'metro') errors.push(`${at}.versions.bundlers.native.name must be metro: native bundles are full Metro bundles`)
    if (key === 'web' && (typeof bundler.name !== 'string' || bundler.name.length < 1 || bundler.name.length > 64)) {
      errors.push(`${at}.versions.bundlers.web.name must name the web bundler`)
    }
    if (typeof bundler.version !== 'string' || !SEMVER.test(bundler.version)) {
      errors.push(`${at}.versions.bundlers.${key}.version must be an exact version`)
    }
  }

  const capabilities = isRecord(value.capabilities) ? value.capabilities : {}
  if (!isRecord(value.capabilities)) errors.push(`${at}.capabilities must be an object`)
  exactKeys(errors, `${at}.capabilities`, capabilities, ['required', 'optional'])
  for (const key of ['required', 'optional'] as const) {
    stringList(errors, `${at}.capabilities.${key}`, capabilities[key], 64, item => CAPABILITY.test(item), 'name@major capabilities')
  }
  stringList(errors, `${at}.collections`, value.collections, 64,
    item => item.length >= 1 && item.length <= 128, 'collection ids of 1-128 characters')

  if (errors.length) return {frontend: null, errors}
  return {
    frontend: {
      contractVersion: REACT_NATIVE_CONTRACT_VERSION,
      placement: value.kind as ReactNativePlacement,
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
    else if (bundle.platform !== 'web' && isReactNativeDevelopmentBundle(bytes)) {
      // Exactly the MPS/iOS-host rule: production Metro bundles only,
      // even locally. A __DEV__ bundle installs developer tools, HMR
      // and LogBox and reaches dev-only native modules the host does
      // not provide, so it is refused here, not at mount.
      errors.push(`React Native ${bundle.platform} bundle is a Metro development bundle; production bundles only (dev=false)`)
    }
    else if (!bytes.includes(REACT_NATIVE_ROOT_COMPONENT)) errors.push(`React Native ${bundle.platform} bundle does not register ${REACT_NATIVE_ROOT_COMPONENT}`)
  }
  return errors
}
