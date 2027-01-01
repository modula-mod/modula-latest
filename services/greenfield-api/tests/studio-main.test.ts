import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {buildMainPackage} from '../src/publisher/studio-main-package.js'
import {MainRepository, mainTarget, type MainTarget} from '../src/publisher/studio-main-source.js'
import {buildStudioPackage} from '../src/publisher/studio-package.js'
import {readTarGz} from '../src/lib/tar-gz.js'
import {mainTransport, studioFixture} from './helpers/studio-fixture.js'
import {BUILDER_TEST_COMMIT, BUILDER_TEST_REPOSITORY} from './helpers/builder-release-fixture.js'

const recipe = {
  publisherId: 'test.builder', productId: 'test.builder.sample', repository: BUILDER_TEST_REPOSITORY,
  kind: 'panel' as const, items: ['Lunch'], title: 'Packing', notes: 'Start a weekend packing list.',
  version: '1.0.0-beta.1', contact: 'https://modula.digital',
}
const source = {commit: BUILDER_TEST_COMMIT, firstParty: false, licenceEvidence: 'test-only'}
const template = studioFixture()
const archive = buildStudioPackage(recipe, template, source).archive
let dir: string
let target: MainTarget
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'main-reader-'))
  target = {...recipe, ...source, allowBeta: true, repositoryId: '7654321', tokenFile: join(dir, 'token')}
  writeFileSync(target.tokenFile, 'local-placeholder')
})
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, {recursive: true, force: true}) })

function operation(tree = mainTransport(archive)) {
  const calls: string[] = []
  const repo = new MainRepository(target, async (url, init) => {
    const {hostname, pathname} = new URL(String(url))
    if (init?.method !== 'GET' || init.redirect !== 'error' || hostname !== 'api.github.com') throw Error('Unexpected request')
    const path = pathname.slice(('/repos/' + target.repository).length)
    calls.push(path)
    return tree.read(path, true)
  })
  return {calls, run: async () => buildMainPackage(target, await repo.snapshot(), true)}
}

describe('Studio read-only main package', () => {
  it('rebuilds the same exact package, ignoring unrelated files without reading them', async () => {
    const tree = mainTransport(archive)
    const unused = 'd'.repeat(40)
    tree.tree.push({path: 'scripts/install.js', sha: unused, mode: '100644', type: 'blob', size: 12})
    const first = operation(tree)
    const built = await first.run()
    expect(built.packageBytes!.equals((await operation().run()).packageBytes!)).toBe(true)
    expect(first.calls.some(path => path.includes(unused) || path.includes('releases') || path.includes('tags'))).toBe(false)
    expect(built.releaseTag.startsWith('modula-main-' + BUILDER_TEST_COMMIT + '-')).toBe(true)
  })

  it('rejects a repository with the same name after replacement', async () => {
    target.repositoryId = '100'
    await expect(operation().run()).rejects.toMatchObject({code: 'GITHUB_UNAVAILABLE'})
  })

  it('rejects missing and ambiguous target configuration', async () => {
    const path = join(dir, 'targets')
    vi.stubEnv('MODULA_STUDIO_MAIN_TARGETS_FILE', path)
    await expect(mainTarget(recipe.productId)).rejects.toMatchObject({code: 'SIGNING_NOT_CONFIGURED'})
    writeFileSync(path, JSON.stringify([target, target]))
    await expect(mainTarget(recipe.productId)).rejects.toMatchObject({code: 'SIGNING_NOT_CONFIGURED'})
  })

  it.each(['120000', '100755', '160000'])('refuses non-regular input %s', async mode => {
    const tree = mainTransport(archive)
    tree.tree.find(t => t.path.endsWith('/ios.js'))!.mode = mode
    await expect(operation(tree).run()).rejects.toMatchObject({code: 'INVALID_SOURCE_RELEASE'})
  })

  it('rejects mismatched Git object bytes', async () => {
    const tree = mainTransport(archive)
    const file = tree.tree.find(t => t.path.endsWith('/ios.js'))!
    tree.blobs.set(file.sha, Buffer.alloc(file.size))
    await expect(operation(tree).run()).rejects.toMatchObject({code: 'GITHUB_UNAVAILABLE'})
  })

  it('rejects oversized blobs before requesting them', async () => {
    const tree = mainTransport(archive)
    const file = tree.tree.find(t => t.path.endsWith('/ios.js'))!
    file.size = 50_000_000
    const test = operation(tree)
    await expect(test.run()).rejects.toMatchObject({code: 'INVALID_SOURCE_RELEASE'})
    expect(test.calls.some(path => path.endsWith(file.sha))).toBe(false)
  })

  it('never promotes a development manifest, even on an enabled target', async () => {
    const dev = buildStudioPackage(recipe, template)
    await expect(operation(mainTransport(dev.archive)).run()).rejects.toThrow('Private development')
  })

  it.each(['sdk', 'commit', 'path', 'channel', 'permission', 'artwork', 'identity', 'contact'])('refuses an unsafe or unsupported %s', async name => {
    const files = readTarGz(archive, {maxUncompressedBytes: 50_000_000})
    const raw = JSON.parse(files.get('modula.product.json')!.toString())
    if (name === 'sdk') delete raw.frontend.reactNative.versions.moduleSdk
    if (name === 'commit') raw.source.commit = 'b'.repeat(40)
    if (name === 'path') raw.presentation.icon.path = 'assets/../.env'
    if (name === 'channel') raw.release.channel = 'development'
    if (name === 'permission') raw.permissions = [{id: 'admin', reason: 'Extra access'}]
    if (name === 'artwork') raw.presentation.cover.developmentAsset = true
    if (name === 'identity') raw.identity.id = 'test.builder.other'
    if (name === 'contact') raw.support.privacy = 'https://example.com'
    files.set('modula.product.json', Buffer.from(JSON.stringify(raw)))
    await expect(buildMainPackage(target, {
      commit: BUILDER_TEST_COMMIT,
      read: async paths => new Map(paths.map(path => [path, files.get(path)!])),
    }, true)).rejects.toMatchObject({code: 'INVALID_SOURCE_RELEASE'})
  })
})
