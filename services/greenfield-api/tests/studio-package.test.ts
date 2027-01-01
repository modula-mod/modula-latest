import {describe, expect, it} from 'vitest'
import {manifestChecksum, validateGreenfieldModuleManifest} from '@modula/greenfield-module-manifest'
import {readTarGz} from '../src/lib/tar-gz.js'
import {buildStudioPackage, parseStudioRecipe} from '../src/publisher/studio-package.js'
import {studioFixture} from './helpers/studio-fixture.js'

const recipe = {
  kind: 'panel', productId: 'example.tools.packing', publisherId: 'example', title: 'Weekend packing',
  repository: 'example/packing', version: '1.0.0-beta.1', items: ['Lunch', 'Tickets'],
  contact: 'https://modula.digital', notes: 'Check the essentials for a weekend outdoors.',
}
const source = {commit: 'a'.repeat(40), firstParty: false, licenceEvidence: 'test-record'}

describe('Studio package boundaries', () => {
  it('accepts a fixed recipe only, without scripts, credentials or stable versions', () => {
    for (const change of [{script: 'run'}, {token: 'unsupported'}, {version: '1.0.0'},
      {items: []}, {items: Array(33).fill('a')}, {kind: 'tab'}, {repository: 'https://example.com/a'}]) {
      expect(() => parseStudioRecipe({...recipe, ...change})).toThrow()
    }
  })

  it('reserves 0.0.0 for private iPhone testing without creating release material', () => {
    for (const kind of ['module', 'panel']) {
      const input = {...recipe, kind, version: '0.0.0'}
      expect(() => parseStudioRecipe(input)).toThrow()
      expect(() => parseStudioRecipe({...input, version: '1.0.0'}, 'private')).toThrow()
      const preview = parseStudioRecipe(input, 'private')
      expect(() => buildStudioPackage(preview, studioFixture(), source)).toThrow()
      const {archive, packageBytes, provenance} = buildStudioPackage(preview, studioFixture())
      expect(packageBytes).toBeNull()
      expect(provenance).toBeNull()
      const files = readTarGz(archive, {maxUncompressedBytes: 16 * 1024 * 1024})
      expect(files.has('module.manifest.json')).toBe(false)
      const product = JSON.parse(files.get('modula.product.json')!.toString())
      expect(product.identity).toMatchObject({kind, status: 'development', visibility: 'private', version: '0.0.0'})
      expect(product.release.channel).toBe('development')
      expect(product.source.releaseTag).toBeUndefined()
    }
  })

  it('refuses a panel adapter that requests a host or contributes to another product', () => {
    const {packageBytes} = buildStudioPackage(parseStudioRecipe(recipe), studioFixture(), source)
    const members = readTarGz(packageBytes!, {maxUncompressedBytes: 16 * 1024 * 1024})
    const manifest = JSON.parse(members.get('package/module.manifest.json')!.toString())
    expect(validateGreenfieldModuleManifest(manifest).valid).toBe(true)
    for (const key of ['targets', 'extensionPoints', 'contributions']) {
      const updated = structuredClone(manifest)
      updated.extensionProduct[key] = ['another.host']
      updated.integrity.manifestSha256 = manifestChecksum(updated)
      expect(validateGreenfieldModuleManifest(updated).issues.some(i => i.code === 'INVALID_PANEL_ADAPTER')).toBe(true)
    }
  })
})
