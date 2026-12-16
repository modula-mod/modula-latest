import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import test from 'node:test'
import {ingestProductManifest} from '../ingest.js'
import {
  isPlainJavaScript,
  isReactNativeDevelopmentBundle,
  REACT_NATIVE_BUNDLE_MEDIA_TYPE,
  REACT_NATIVE_BUNDLE_MEDIA_TYPES,
  REACT_NATIVE_DEVELOPMENT_MARKER,
  REACT_NATIVE_WEB_BUNDLE_MEDIA_TYPE,
  REACT_NATIVE_SETTINGS_LIMITS,
  validateReactNativeFrontend,
  verifyReactNativeBundleBytes,
} from '../react-native.js'

const bundle = Buffer.from('AppRegistry.registerComponent("ModulaContributionRoot", () => Root);\n')
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

/** The MPS #19 frontend.reactNative shape, mirroring its validator
 * fixture: three platform bundles under bundles/, inventoried entries,
 * assets and build.json, pinned versions, closed imports. */
function declaration(mutate?: (d: any) => void, bundleBodies: Record<string, Buffer> = {}) {
  const bodies = new Map<string, Buffer>([
    ['frontend/react-native/src/index.tsx', Buffer.from('export default function Notes() { return null; }\n')],
    ['frontend/react-native/src/native-entry.tsx', Buffer.from('AppRegistry.registerComponent("ModulaContributionRoot", () => Notes);\n')],
    ['frontend/react-native/src/web-entry.tsx', Buffer.from('AppRegistry.registerComponent("ModulaContributionRoot", () => Notes);\n')],
    ['frontend/react-native/bundles/ios.js', bundleBodies.ios ?? bundle],
    ['frontend/react-native/bundles/android.js', bundleBodies.android ?? bundle],
    ['frontend/react-native/bundles/web.js', bundleBodies.web ?? bundle],
    ['frontend/react-native/build.json', Buffer.from('{"bundlers":{"native":"metro"}}\n')],
    ['frontend/react-native/assets/mark.json', Buffer.from('{"mark":true}\n')],
  ])
  const files = [...bodies.entries()].sort(([a], [b]) => a < b ? -1 : 1)
    .map(([path, body]) => ({path, sha256: sha(body), sizeBytes: body.length}))
  const meta = (path: string) => files.find(file => file.path === path)!
  const d: any = {
    contractVersion: '1.0.0',
    kind: 'tab',
    entry: {
      native: 'frontend/react-native/src/native-entry.tsx',
      web: 'frontend/react-native/src/web-entry.tsx',
      rootComponent: 'ModulaContributionRoot',
    },
    bundles: Object.fromEntries((['ios', 'android', 'web'] as const).map(platform => [platform, {
      ...meta(`frontend/react-native/bundles/${platform}.js`),
      mediaType: REACT_NATIVE_BUNDLE_MEDIA_TYPES[platform],
    }])),
    assets: [{...meta('frontend/react-native/assets/mark.json'), mediaType: 'application/json'}],
    files,
    versions: {
      host: '^1.0.0', bridge: '0.1.0',
      react: '19.2.3', reactNative: '0.87.1', reactNativeWeb: '0.22.0',
      bundlers: {native: {name: 'metro', version: '0.87.3'}, web: {name: 'esbuild', version: '0.28.2'}},
    },
    capabilities: {required: ['records.query@1'], optional: []},
    collections: ['notes'],
    allowedImports: ['react/jsx-runtime', 'react-native'],
    network: 'none',
    nativeCode: 'none',
  }
  mutate?.(d)
  return d
}

test('the MPS #19 shape validates to the normalised internal projection', () => {
  const {frontend, errors} = validateReactNativeFrontend(declaration())
  assert.deepEqual(errors, [])
  assert.equal(frontend?.placement, 'tab')
  assert.equal(frontend?.rootComponent, 'ModulaContributionRoot')
  assert.equal(frontend?.bundler, 'metro')
  assert.deepEqual(frontend?.hostJsExternals, [])
  assert.deepEqual(frontend?.bundles.map(item => item.platform), ['android', 'ios', 'web'])
  assert.deepEqual(frontend?.bundles.map(item => item.path), [
    'frontend/react-native/bundles/android.js',
    'frontend/react-native/bundles/ios.js',
    'frontend/react-native/bundles/web.js',
  ])
  assert.equal(REACT_NATIVE_BUNDLE_MEDIA_TYPE, 'application/vnd.modula.react-native+javascript')
  assert.equal(REACT_NATIVE_WEB_BUNDLE_MEDIA_TYPE, 'application/vnd.modula.react-native-web+javascript')
  assert.deepEqual(frontend?.bundles.map(item => item.mediaType),
    [REACT_NATIVE_BUNDLE_MEDIA_TYPE, REACT_NATIVE_BUNDLE_MEDIA_TYPE, REACT_NATIVE_WEB_BUNDLE_MEDIA_TYPE])
  assert.equal(REACT_NATIVE_SETTINGS_LIMITS.maxBytes, 65_536)
  assert.equal(REACT_NATIVE_SETTINGS_LIMITS.maxKeys, 64)
  assert.equal(REACT_NATIVE_SETTINGS_LIMITS.storage, 'host-local')
})

test('the retired server shape, missing platforms and unknown keys refuse', () => {
  // The pre-alignment server declaration is not a second lane.
  assert.equal(validateReactNativeFrontend({
    contractVersion: '1.0.0', placement: 'tab', rootComponent: 'ModulaContributionRoot',
    bundler: 'metro', codeFormat: 'plain-javascript', includesReactNativeRuntime: true,
    hostJsExternals: [], runtime: {react: '19.2.3', reactNative: '0.87.1', reactNativeWeb: '0.22.0'},
    bundles: [{platform: 'ios', path: 'ios.js', mediaType: REACT_NATIVE_BUNDLE_MEDIA_TYPE, sha256: sha(bundle), sizeBytes: bundle.length}],
  }).frontend, null)
  for (const bad of [
    declaration(d => { delete d.bundles.web }),
    declaration(d => { delete d.bundles.android }),
    declaration(d => { d.bundles.desktop = d.bundles.web }),
    declaration(d => { d.signature = 'no' }),
    declaration(d => { delete d.files }),
    declaration(d => { d.kind = 'widget' }),
    declaration(d => { d.network = 'direct' }),
    declaration(d => { d.nativeCode = 'swift' }),
    declaration(d => { d.entry.rootComponent = 'AnythingElse' }),
    declaration(d => { d.entry.native = 'frontend/react-native/src/missing.tsx' }),
    declaration(d => { d.versions.bridge = '0.2.0' }),
    declaration(d => { d.versions.reactNative = '0.86.0' }),
    declaration(d => { d.versions.host = 'latest' }),
    declaration(d => { d.versions.bundlers.native.name = 'webpack' }),
    declaration(d => { d.versions.bundlers.web.version = 'latest' }),
    declaration(d => { d.allowedImports = ['axios'] }),
    declaration(d => { d.allowedImports = ['@modula/module-sdk'] }),
    declaration(d => { d.capabilities.required = ['records'] }),
    declaration(d => { d.capabilities.required = ['records.query@1', 'records.query@1'] }),
    declaration(d => { d.collections = ['notes', 'notes'] }),
  ]) {
    assert.equal(validateReactNativeFrontend(bad).frontend, null, JSON.stringify(validateReactNativeFrontend(bad).errors))
  }
  // The SDK import with its exact pin is the one legal extra.
  assert.notEqual(validateReactNativeFrontend(declaration(d => {
    d.allowedImports = ['@modula/module-sdk']; d.versions.moduleSdk = '1.0.0'
  })).frontend, null)
})

test('one media type per artifact and an exact agreeing inventory', () => {
  for (const bad of [
    declaration(d => { d.bundles.web.mediaType = REACT_NATIVE_BUNDLE_MEDIA_TYPE }),
    declaration(d => { d.bundles.ios.mediaType = REACT_NATIVE_WEB_BUNDLE_MEDIA_TYPE }),
    declaration(d => { d.bundles.android.mediaType = 'application/javascript' }),
    declaration(d => { d.bundles.ios.path = 'frontend/react-native/ios.js' }),
    declaration(d => { d.bundles.ios.sha256 = 'a'.repeat(64) }),
    declaration(d => { d.bundles.ios.sizeBytes = 12_000_001 }),
    declaration(d => { d.bundles.android.path = d.bundles.ios.path }),
    declaration(d => { d.files.reverse() }),
    declaration(d => { d.files.push({path: 'frontend/react-native/extra.txt', sha256: sha('x'), sizeBytes: 1}); d.files.sort((a: any, b: any) => a.path < b.path ? -1 : 1) }),
    declaration(d => { d.files.push({path: 'frontend/react-native/src/native.swift', sha256: sha('x'), sizeBytes: 1}); d.files.sort((a: any, b: any) => a.path < b.path ? -1 : 1) }),
    declaration(d => { d.files.push({path: 'frontend/react-native/src/../escape.ts', sha256: sha('x'), sizeBytes: 1}) }),
    declaration(d => { d.assets[0].sha256 = 'b'.repeat(64) }),
    declaration(d => { d.assets[0].mediaType = '' }),
  ]) {
    assert.equal(validateReactNativeFrontend(bad).frontend, null)
  }
})

test('inventory consumption checks real bytes, plain JS and the host root', () => {
  const frontend = validateReactNativeFrontend(declaration()).frontend!
  assert.deepEqual(verifyReactNativeBundleBytes(frontend, () => bundle), [])
  assert.match(verifyReactNativeBundleBytes(frontend, () => null).join('; '), /missing/)
  assert.match(verifyReactNativeBundleBytes(frontend, () => Buffer.from('x')).join('; '), /size/)
  const hermes = Buffer.from([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 1, 2])
  assert.equal(isPlainJavaScript(hermes), false)
  assert.equal(isPlainJavaScript(Buffer.from('a\0b')), false)
  assert.equal(isPlainJavaScript(bundle), true)
})

test('production Metro bundles only: a __DEV__ native bundle refuses', () => {
  const dev = Buffer.from(`var ${REACT_NATIVE_DEVELOPMENT_MARKER}process={};\n${bundle.toString()}`)
  assert.equal(isReactNativeDevelopmentBundle(dev), true)
  const frontend = validateReactNativeFrontend(declaration(undefined, {ios: dev})).frontend!
  assert.match(
    verifyReactNativeBundleBytes(frontend, path => path.endsWith('ios.js') ? dev : bundle).join('; '),
    /development bundle/)
  // The same words beyond the first 1,024 bytes are module code in a
  // production bundle and must not trip the rule (MPS #19, iOS host).
  const production = Buffer.from(
    `var ${REACT_NATIVE_DEVELOPMENT_MARKER.replace('__DEV__=true', '__DEV__=false')}${' '.repeat(1_200)}var s='${REACT_NATIVE_DEVELOPMENT_MARKER}';\n${bundle.toString()}`)
  assert.equal(isReactNativeDevelopmentBundle(production), false)
  const ok = validateReactNativeFrontend(declaration(undefined, {ios: production})).frontend!
  assert.deepEqual(verifyReactNativeBundleBytes(ok, path => path.endsWith('ios.js') ? production : bundle), [])
})

test('ingest recognises react-native and refuses a declarative artifact beside it', () => {
  const product = {
    productStandard: '1.0',
    identity: {id: 'digital.modula.rn-proof', kind: 'module', version: '0.1.0', displayName: 'RN proof'},
    publisher: {id: 'modula'},
    source: {repository: 'modula-mod/rn-proof', commit: 'a'.repeat(40)},
    frontend: {mode: 'react-native', reactNative: declaration(d => { d.kind = 'module' })},
    backend: {mode: 'none'},
    compatibility: {greenfieldProtocol: 'greenfield.v1'},
  }
  const result = ingestProductManifest({filename: 'modula.product.json', bytes: JSON.stringify(product)})
  assert.equal(result.ok, true, result.diagnostics.map(item => item.message).join('; '))
  assert.equal(result.product?.frontendMode, 'react-native')
  assert.equal(result.product?.reactNative?.bundles.length, 3)
  assert.equal(result.product?.frontendArtifact, null)

  const mixed = {...product, frontend: {...product.frontend, artifact: {path: 'frontend/frontend.manifest.json', mediaType: 'application/vnd.modula.frontend+json', sha256: 'b'.repeat(64), schemaVersion: '1.0.0'}}}
  assert.equal(ingestProductManifest({filename: 'modula.product.json', bytes: JSON.stringify(mixed)}).ok, false)
  const smuggled = {...product, frontend: {mode: 'none', reactNative: declaration()}}
  assert.equal(ingestProductManifest({filename: 'modula.product.json', bytes: JSON.stringify(smuggled)}).ok, false)
})
