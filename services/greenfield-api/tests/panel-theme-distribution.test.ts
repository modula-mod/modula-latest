import {createHash} from 'node:crypto'
import {gzipSync} from 'node:zlib'
import {describe, expect, it} from 'vitest'
import type {PackageReleaseDescriptor} from '@modula/greenfield-module-registry-contracts'
import {assertPanelThemeDistribution, assertPanelThemeOwnCategory, verifyOptionalArchive} from '../src/modules/github-release-sync-service.js'
import {resolvePackageClosure} from '../src/modules/package-closure-resolver.js'

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function tarEntry(path: string, bytes: Buffer): Buffer {
  const header = Buffer.alloc(512)
  header.write(path, 0, 100, 'utf8')
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(`${bytes.length.toString(8).padStart(11, '0')}\0`, 124)
  header.write('00000000000\0', 136)
  header.write('        ', 148)
  header.write('0', 156)
  header.write('ustar\0', 257)
  header.write('00', 263)
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  return Buffer.concat([header, bytes, Buffer.alloc(Math.ceil(bytes.length / 512) * 512 - bytes.length)])
}

function archive(files: Record<string, Buffer>): Buffer {
  const inventory = Buffer.from(JSON.stringify({
    schema: 'modula.package-files.1',
    files: Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, sha256(bytes)])),
  }))
  return gzipSync(Buffer.concat([
    ...Object.entries(files).map(([path, bytes]) => tarEntry(path, bytes)),
    tarEntry('package.files.json', inventory), Buffer.alloc(1024),
  ]))
}

const frontend = Buffer.from('{"schema":"modula.frontend.1.0","views":[]}')
const themeJson = Buffer.from(JSON.stringify({
  schema: 'modula.theme.1', id: 'digital.modula.themes.north-sea', version: '1.0.0', themeAPI: 1,
  name: {'en-GB': 'North Sea'}, summary: {'en-GB': 'Deep teal water and sea-glass light.'},
  accent: '#2F7F8C', onAccent: '#FFFFFF',
  light: {canvas: '#EEF5F6', surface: '#FFFFFF', elevated: '#DEECEE', textPrimary: '#10242A',
    textSecondary: '#3E5A61', textSecondaryHighContrast: '#243E45', textTertiary: '#506C73'},
  dark: {canvas: '#0C1B20', surface: '#14282F', elevated: '#172E37', textPrimary: '#EAF5F7',
    textSecondary: '#B9D2D8', textSecondaryHighContrast: '#D8E9ED', textTertiary: '#93B3BB'},
}))
const distribution = (category: string, extra: Record<string, unknown> = {}) => ({
  schema: 'modula.package.1', category, dependencies: [], requiredCapabilities: [],
  artifact: {mediaType: 'application/gzip'}, ...extra,
})
const product = (extra: Record<string, unknown>) => ({
  kind: 'panel', productId: 'digital.modula.panels.converter', version: '1.0.0',
  frontendMode: 'declarative', backendMode: 'none', permissions: [], ...extra,
}) as never

describe('panel and theme package archives', () => {
  it('panel: declarative frontend content only, bound byte for byte', () => {
    const files = verifyOptionalArchive(archive({'frontend/frontend.manifest.json': frontend, LICENSE: Buffer.from('MIT')}), 'panel')
    expect(() => assertPanelThemeDistribution({
      category: 'panel', product: product({}), distribution: distribution('panel'), frontendBytes: frontend, files,
    })).not.toThrow()
    // A substituted frontend, a script member, a module relabelled as a
    // panel, and a dependency graph all fail closed.
    expect(() => assertPanelThemeDistribution({
      category: 'panel', product: product({}), distribution: distribution('panel'),
      frontendBytes: Buffer.from('{"other":true}'), files,
    })).toThrow(/byte for byte/)
    expect(() => verifyOptionalArchive(archive({'frontend/frontend.manifest.json': frontend, 'main.js': Buffer.from('x')}), 'panel'))
      .toThrow(/unsupported member/)
    expect(() => verifyOptionalArchive(archive({'data.json': frontend}), 'panel')).toThrow(/lacks frontend/)
    expect(() => assertPanelThemeDistribution({
      category: 'panel', product: product({kind: 'module'}), distribution: distribution('panel'), frontendBytes: frontend, files,
    })).toThrow(/product kind/)
    expect(() => assertPanelThemeDistribution({
      category: 'panel', product: product({}),
      distribution: distribution('panel', {dependencies: [{packageId: 'digital.modula.x', versionRange: '*'}]}),
      frontendBytes: frontend, files,
    })).toThrow(/root-only/)
  })

  it('theme: exactly theme.json, no permissions, device validator at ingest', () => {
    const files = verifyOptionalArchive(archive({'theme.json': themeJson}), 'theme')
    const themeProduct = product({kind: 'theme', productId: 'digital.modula.themes.north-sea', frontendMode: 'none'})
    expect(() => assertPanelThemeDistribution({
      category: 'theme', product: themeProduct, distribution: distribution('theme'), frontendBytes: null, files,
    })).not.toThrow()
    expect(() => verifyOptionalArchive(archive({'theme.json': themeJson, 'art.png': Buffer.from('x')}), 'theme'))
      .toThrow(/exactly theme\.json/)
    expect(() => assertPanelThemeDistribution({
      category: 'theme', product: product({kind: 'theme', productId: 'digital.modula.themes.north-sea', frontendMode: 'none',
        permissions: [{id: 'records:read', reason: 'no'}]}),
      distribution: distribution('theme'), frontendBytes: null, files,
    })).toThrow(/no frontend, backend, permissions/)
    const bad = verifyOptionalArchive(archive({'theme.json': Buffer.from(themeJson.toString().replace('#10242A', '#EEF5F6'))}), 'theme')
    expect(() => assertPanelThemeDistribution({
      category: 'theme', product: themeProduct, distribution: distribution('theme'), frontendBytes: null, files: bad,
    })).toThrow(/MPS-THEME-001/)
    expect(() => assertPanelThemeDistribution({
      category: 'theme', product: product({kind: 'theme', productId: 'digital.modula.themes.other', frontendMode: 'none'}),
      distribution: distribution('theme'), frontendBytes: null, files,
    })).toThrow(/identity/)
  })

  it('panel and theme products must declare their own category', () => {
    // The reverse gap: a panel/theme product relabelling its distribution
    // as another category must fail before any archive check, including
    // model-data, which has no archive verification of its own.
    for (const kind of ['panel', 'theme']) {
      for (const category of ['module', 'model-data', 'asset-pack', 'web-runtime', 'game-content']) {
        expect(() => assertPanelThemeOwnCategory(product({kind}), category))
          .toThrow(/must declare its own distribution category/)
      }
      const other = kind === 'panel' ? 'theme' : 'panel'
      expect(() => assertPanelThemeOwnCategory(product({kind}), other))
        .toThrow(/must declare its own distribution category/)
      expect(() => assertPanelThemeOwnCategory(product({kind}), kind)).not.toThrow()
    }
    // Other kinds keep their existing categories.
    expect(() => assertPanelThemeOwnCategory(product({kind: 'module'}), 'module')).not.toThrow()
    expect(() => assertPanelThemeOwnCategory(product({kind: 'module'}), 'model-data')).not.toThrow()
    expect(() => assertPanelThemeOwnCategory(product({kind: 'game'}), 'game-content')).not.toThrow()
  })
})

const release = (packageId: string, category: PackageReleaseDescriptor['category'], digit: string,
                 extra: Partial<PackageReleaseDescriptor> = {}): PackageReleaseDescriptor => ({
  schemaVersion: 'modula.package.1', packageId, publisherId: 'modula', category, version: '1.0.0',
  releaseId: `${packageId}:1.0.0`,
  artifact: {sha256: digit.repeat(64), compressedSizeBytes: 1000, installedSizeEstimateBytes: 2000,
    mediaType: 'application/gzip', download: {pathOrUrl: `/v1/artifacts/${digit.repeat(64)}`, authorization: 'bearer', range: true}},
  signature: {algorithm: 'Ed25519', keyId: 'qa-key', signature: 'qa-signature', statementDigest: null},
  trust: {verified: true, publisherVerified: true, revoked: false}, minimumHostVersion: '>=1.1.0',
  platforms: ['ios'], dependencies: [], requiredCapabilities: [], cachePolicy: 'retain-while-owned',
  sharing: 'public-immutable', ...extra,
})
const request = (requested: string[], available: PackageReleaseDescriptor[]) => ({
  requested: requested.map(packageId => ({packageId, versionRange: '*'})), available,
  hostVersion: '1.1.0', platform: 'ios', hostCapabilities: new Set<string>(),
  trustedPublishers: new Set(['modula']), installedPublicDigests: new Set<string>(),
})

describe('panel and theme install plans', () => {
  const panel = release('digital.modula.panels.converter', 'panel', 'a')
  const theme = release('digital.modula.themes.north-sea', 'theme', 'b')

  it('resolves a root-only panel and a root-only theme lock', () => {
    expect(resolvePackageClosure(request([panel.packageId], [panel, theme])).packages.map(item => item.category)).toEqual(['panel'])
    expect(resolvePackageClosure(request([theme.packageId], [panel, theme])).packages.map(item => item.category)).toEqual(['theme'])
  })

  it('never pulls a panel or theme in as a dependency, and rejects unreviewed shapes', () => {
    const host = release('digital.modula.host', 'module', 'c', {dependencies: [{packageId: theme.packageId, versionRange: '*'}]})
    expect(() => resolvePackageClosure(request([host.packageId], [host, theme]))).toThrow(/cannot be a dependency/)
    expect(() => resolvePackageClosure(request([panel.packageId],
      [{...panel, dependencies: [{packageId: theme.packageId, versionRange: '*'}]}, theme]))).toThrow(/root-only/)
    expect(() => resolvePackageClosure(request([theme.packageId],
      [{...theme, requiredCapabilities: ['native.camera']}]))).toThrow(/must not require/)
    expect(() => resolvePackageClosure(request([theme.packageId],
      [{...theme, artifact: {...theme.artifact, mediaType: 'application/json'}}]))).toThrow(/root-only/)
    expect(() => resolvePackageClosure(request([panel.packageId],
      [{...panel, trust: {...panel.trust, revoked: true}}]))).toThrow(/revoked/)
    expect(() => resolvePackageClosure(request([panel.packageId],
      [{...panel, trust: {...panel.trust, verified: false}}]))).toThrow(/not trusted/)
  })
})
