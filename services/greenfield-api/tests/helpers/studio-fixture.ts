import {createHash} from 'node:crypto'
import {readTarGz} from '../../src/lib/tar-gz.js'
import {readFileSync} from 'node:fs'
import {studioDigest} from '../../src/publisher/studio-package.js'
import {BUILDER_TEST_COMMIT, BUILDER_TEST_REPOSITORY, type FixtureGithubSource} from './builder-release-fixture.js'

// CI tests the transport and byte bindings without committing compiled JS.
// A disposable rehearsal can also use the output of ops/studio/build.mjs.
export function studioFixture() {
  if (process.env.MODULA_TEST_STUDIO_TEMPLATE) return readFileSync(process.env.MODULA_TEST_STUDIO_TEMPLATE)
  const files: Record<string, Buffer> = {}
  const meta = (path: string, value: string) => {
    const bytes = Buffer.from(value)
    files[path] = bytes
    return {path, sha256: studioDigest(bytes), sizeBytes: bytes.length}
  }
  const code = 'AppRegistry.registerComponent("ModulaContributionRoot", () => "MODULA_STUDIO_CHECKLIST_1");'
  const sources = ['index', 'native-entry', 'web-entry'].map(name =>
    meta('frontend/react-native/src/' + name + '.tsx', name === 'index' ? code : 'import "./index"'))
  const build = meta('frontend/react-native/build.json', JSON.stringify({sourceFiles: sources}))
  const bundles = ['ios', 'android', 'web'].map(platform => meta('frontend/react-native/bundles/' + platform + '.js', code))
  const rn = {contractVersion: '1.0.0', kind: 'module', entry: {
    native: sources[1]!.path, web: sources[2]!.path, rootComponent: 'ModulaContributionRoot',
  }, files: [...sources, build, ...bundles].sort((a, b) => a.path < b.path ? -1 : 1), assets: [], bundles: Object.fromEntries(
    ['ios', 'android', 'web'].map((platform, i) => [platform, {...bundles[i], mediaType:
      platform === 'web' ? 'application/vnd.modula.react-native-web+javascript' : 'application/vnd.modula.react-native+javascript'}])),
  versions: {host: '^1.0.0', bridge: '0.1.0', react: '19.2.3', reactNative: '0.87.1', reactNativeWeb: '0.22.0', moduleSdk: '0.2.0',
    bundlers: {native: {name: 'metro', version: '0.87.3'}, web: {name: 'esbuild', version: '0.28.2'}}},
  allowedImports: ['react', 'react-native', '@modula/module-sdk'], network: 'none', nativeCode: 'none',
  capabilities: {required: [], optional: []}, collections: []}
  const raw = {schema: 'modula.product.1.1', productStandard: '1.1', backend: {mode: 'none'},
    frontend: {mode: 'react-native', reactNative: rn}, compatibility: {platforms: ['ios', 'android', 'web']}, permissions: []}
  for (const [file, width, height] of [['icon', 512, 512], ['cover', 1200, 630], ['help', 780, 960]] as const) {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XTVB7wAAAABJRU5ErkJggg==', 'base64')
    png.writeUInt32BE(width, 16)
    png.writeUInt32BE(height, 20)
    files['assets/' + file + '.png'] = png
  }
  return Buffer.from(JSON.stringify({raw, pin: 'test', files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.toString('base64')]))}))
}

export function studioGitHub(source: FixtureGithubSource) {
  let tag = ''
  let bytes = new Map<string, Buffer>()
  let writes = 0
  let privateRepo = true
  let main: ReturnType<typeof mainTransport> | undefined
  const transport: typeof fetch = async (target, init) => {
    const url = new URL(String(target))
    const path = url.pathname.slice(('/repos/' + BUILDER_TEST_REPOSITORY).length)
    if (!url.pathname.startsWith('/repos/' + BUILDER_TEST_REPOSITORY) || init?.redirect !== 'error') throw Error('Wrong source')
    if (main) {
      if (init.method !== 'GET') throw Error('Read-only repository')
      return main.read(path, privateRepo)
    }
    if (!path) return Response.json({full_name: BUILDER_TEST_REPOSITORY, id: 7654321, private: privateRepo, default_branch: 'main'})
    if (path === '/commits/main') return Response.json({sha: BUILDER_TEST_COMMIT})
    if (path.startsWith('/releases/tags/')) {
      const row = source.releases.get(path.split('/').at(-1)!)
      return row ? Response.json({...row.release, tag_name: row.release.tagName}) : new Response('', {status: 404})
    }
    if (path.startsWith('/git/ref/tags/')) return new Response('', {status: 404})
    if (path === '/releases' && init.method === 'POST') {
      const meta = JSON.parse(String(init.body))
      if (meta.draft !== true || meta.target_commitish !== BUILDER_TEST_COMMIT || !meta.prerelease) throw Error('Wrong revision')
      tag = meta.tag_name
      bytes = new Map()
      writes++
      return Response.json({id: 44, draft: true, tag_name: tag})
    }
    if (path === '/releases/44/assets' && url.hostname === 'uploads.github.com') {
      const name = url.searchParams.get('name')!
      const packageBytes = Buffer.from(init.body as Uint8Array)
      bytes.set(name, packageBytes)
      return Response.json({name, digest: 'sha256:' + studioDigest(packageBytes)})
    }
    if (path === '/releases/44' && init.method === 'PATCH') {
      const assets = [...bytes].map(([name, data]) => ({name, apiUrl: 'fixture', size: data.length, digest: 'sha256:' + studioDigest(data)}))
      source.releases.set(tag, {release: {name: tag, tagName: tag, draft: false, prerelease: true, publishedAt: null, assets}, bytes})
      return Response.json({tag_name: tag, prerelease: true, draft: false})
    }
    throw Error('Unexpected request')
  }
  return {transport, setMain: (value?: ReturnType<typeof mainTransport>) => { main = value }, writes: () => writes, privacy: (value: boolean) => { privateRepo = value }}
}

// A real Git blob identity for each file. No release tag, assets or legacy release source.
export function mainTransport(archive: Buffer) {
  const files = readTarGz(archive, {maxUncompressedBytes: 50_000_000})
  const blobs = new Map<string, Buffer>()
  const tree = [...files].map(([path, bytes]) => {
    const sha = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
    blobs.set(sha, bytes)
    return {path, type: 'blob', mode: '100644', size: bytes.length, sha}
  })
  const ref = {type: 'commit', sha: BUILDER_TEST_COMMIT}
  const treeSha = 'b'.repeat(40)
  return {ref, tree, blobs, read(path: string, privateRepo: boolean) {
    if (!path) return Response.json({full_name: BUILDER_TEST_REPOSITORY, id: 7654321, private: privateRepo, archived: false, default_branch: 'main'})
    if (path === '/git/ref/heads/main') return Response.json({ref: 'refs/heads/main', object: ref})
    if (path === '/git/commits/' + ref.sha) return Response.json({sha: ref.sha, tree: {sha: treeSha}})
    if (path === '/git/trees/' + treeSha) return Response.json({sha: treeSha, truncated: false, tree})
    const sha = path.split('/').at(-1)!
    const bytes = blobs.get(sha)
    if (!bytes || path !== '/git/blobs/' + sha) throw Error('Unexpected request')
    return Response.json({sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64')})
  }}
}
