import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import test from 'node:test'
import {ingestProductManifest} from '../ingest.js'
import {
  isPlainJavaScript,
  REACT_NATIVE_BUNDLE_MEDIA_TYPE,
  REACT_NATIVE_BUNDLE_MEDIA_TYPES,
  REACT_NATIVE_WEB_BUNDLE_MEDIA_TYPE,
  REACT_NATIVE_SETTINGS_LIMITS,
  validateReactNativeFrontend,
  verifyReactNativeBundleBytes,
} from '../react-native.js'

const bundle = Buffer.from('AppRegistry.registerComponent("ModulaContributionRoot", () => Root);\n')
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function declaration(overrides: Record<string, unknown> = {}) {
  return {
    contractVersion: '1.0.0',
    placement: 'tab',
    rootComponent: 'ModulaContributionRoot',
    bundler: 'metro',
    codeFormat: 'plain-javascript',
    includesReactNativeRuntime: true,
    hostJsExternals: [],
    runtime: {react: '19.2.3', reactNative: '0.87.1', reactNativeWeb: '0.22.0'},
    bundles: ['web', 'ios', 'android'].map(platform => ({
      platform,
      path: `frontend/react-native/${platform}.js`,
      mediaType: REACT_NATIVE_BUNDLE_MEDIA_TYPES[platform as keyof typeof REACT_NATIVE_BUNDLE_MEDIA_TYPES],
      sha256: sha(bundle),
      sizeBytes: bundle.length,
    })),
    ...overrides,
  }
}

test('the one RN contract validates and sorts the platform inventory', () => {
  const {frontend, errors} = validateReactNativeFrontend(declaration())
  assert.deepEqual(errors, [])
  assert.equal(frontend?.placement, 'tab')
  assert.deepEqual(frontend?.bundles.map(item => item.platform), ['android', 'ios', 'web'])
  assert.equal(REACT_NATIVE_BUNDLE_MEDIA_TYPE, 'application/vnd.modula.react-native+javascript')
  assert.equal(REACT_NATIVE_WEB_BUNDLE_MEDIA_TYPE, 'application/vnd.modula.react-native-web+javascript')
  assert.deepEqual(frontend?.bundles.map(item => item.mediaType),
    [REACT_NATIVE_BUNDLE_MEDIA_TYPE, REACT_NATIVE_BUNDLE_MEDIA_TYPE, REACT_NATIVE_WEB_BUNDLE_MEDIA_TYPE])
  assert.equal(REACT_NATIVE_SETTINGS_LIMITS.maxBytes, 65_536)
  assert.equal(REACT_NATIVE_SETTINGS_LIMITS.maxKeys, 64)
  assert.equal(REACT_NATIVE_SETTINGS_LIMITS.storage, 'host-local')
})

test('externals, bytecode, another root, unpinned versions and unknown keys refuse', () => {
  for (const bad of [
    declaration({hostJsExternals: ['react']}),
    declaration({codeFormat: 'hermes-bytecode'}),
    declaration({includesReactNativeRuntime: false}),
    declaration({rootComponent: 'AnythingElse'}),
    declaration({bundler: 'webpack'}),
    declaration({runtime: {react: '19.2.3', reactNative: '0.86.0', reactNativeWeb: '0.22.0'}}),
    declaration({placement: 'widget'}),
    {...declaration(), signature: 'no'},
    declaration({bundles: [{platform: 'ios', path: '../ios.js', mediaType: REACT_NATIVE_BUNDLE_MEDIA_TYPE, sha256: sha(bundle), sizeBytes: bundle.length}]}),
    declaration({bundles: [{platform: 'ios', path: 'ios.js', mediaType: 'application/javascript', sha256: sha(bundle), sizeBytes: bundle.length}]}),
    // One media type per artifact: RNW never native-typed, native never web-typed.
    declaration({bundles: [{platform: 'web', path: 'web.js', mediaType: REACT_NATIVE_BUNDLE_MEDIA_TYPE, sha256: sha(bundle), sizeBytes: bundle.length}]}),
    declaration({bundles: [{platform: 'ios', path: 'ios.js', mediaType: REACT_NATIVE_WEB_BUNDLE_MEDIA_TYPE, sha256: sha(bundle), sizeBytes: bundle.length}]}),
    declaration({bundles: [{platform: 'android', path: 'android.js', mediaType: REACT_NATIVE_WEB_BUNDLE_MEDIA_TYPE, sha256: sha(bundle), sizeBytes: bundle.length}]}),
    declaration({bundles: [
      {platform: 'ios', path: 'a.js', mediaType: REACT_NATIVE_BUNDLE_MEDIA_TYPE, sha256: sha(bundle), sizeBytes: bundle.length},
      {platform: 'ios', path: 'b.js', mediaType: REACT_NATIVE_BUNDLE_MEDIA_TYPE, sha256: sha(bundle), sizeBytes: bundle.length},
    ]}),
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

test('ingest recognises react-native and refuses a declarative artifact beside it', () => {
  const product = {
    productStandard: '1.0',
    identity: {id: 'digital.modula.rn-proof', kind: 'module', version: '0.1.0', displayName: 'RN proof'},
    publisher: {id: 'modula'},
    source: {repository: 'modula-mod/rn-proof', commit: 'a'.repeat(40)},
    frontend: {mode: 'react-native', reactNative: declaration({placement: 'module'})},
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
