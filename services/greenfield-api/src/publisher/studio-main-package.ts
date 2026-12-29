import {ingestProductManifest} from '@modula/greenfield-product-standard'
import {deterministicTarGz} from '../forge/codegen-shared.js'
import {verifyPresentationAssetBytes} from '../product-standard/ingest-service.js'
import {verifyStudioInventory} from '../product-standard/rn-inventory.js'
import {consoleError} from './release-job-core.js'
import {mainPrefix, type MainSnapshot, type MainTarget} from './studio-main-source.js'
import {releaseAdapter, studioDigest} from './studio-package.js'

const invalid = (message: string): never => consoleError('INVALID_SOURCE_RELEASE', message)
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const manifestPath = 'modula.product.json'

// Treat the repository as data. This packager has no command execution or
// dependency installation and accepts only precompiled, inventory-bound RN files.
export async function buildMainPackage(target: MainTarget, snapshot: MainSnapshot, beta: boolean) {
  const {kind, publisherId, productId, repository, repositoryId, licenceEvidence, firstParty} = target
  const {commit} = snapshot
  const original = (await snapshot.read([manifestPath])).get(manifestPath)
  if (!original || !/^[0-9a-f]{40}$/.test(commit) || /^0+$/.test(commit)) return invalid('Missing manifest or main commit')
  const parsed = ingestProductManifest({filename: manifestPath, bytes: original})
  const product = parsed.product
  if (!parsed.ok || !product?.reactNative || product.kind !== kind || product.productId !== productId ||
      product.publisherId !== publisherId || product.source.repository !== repository) {
    return invalid('Expected a matching React Native module or panel with valid product metadata on main')
  }
  const raw = JSON.parse(original.toString('utf8'))
  if (raw.source.provider !== 'github' || raw.source.manifestPath !== manifestPath ||
      (raw.source.commit && raw.source.commit !== commit && !/^0{40}$/.test(raw.source.commit)) ||
      raw.source.releaseTag || raw.source.releaseAssetName || raw.release?.signature) {
    return invalid('Source is bound to another release')
  }
  // Both Developer Studio clients require an explicit SDK version, even
  // for bundles that currently import only React and React Native.
  const sdk = raw.frontend.reactNative.versions.moduleSdk
  if (typeof sdk !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(sdk)) {
    return invalid('Rebuild with a versioned module SDK for the Studio host')
  }
  const {version, displayName: title} = product
  const channel = raw.release?.channel
  const notes = raw.release?.notes
  if (!['development', 'beta'].includes(channel)) return invalid('Choose a development or beta manifest')
  if (beta && (!target.allowBeta || channel !== 'beta' || raw.identity.status !== 'beta' || raw.identity.visibility !== 'beta' ||
      !/^\d+\.\d+\.\d+-beta\.\d+$/.test(version) || typeof notes !== 'string' || notes.length < 20 ||
      product.presentationAssets.some(a => a.developmentAsset || !a.sha256) ||
      !product.presentationAssets.some(a => a.role === 'product.icon') ||
      !product.presentationAssets.some(a => a.role === 'product.cover') ||
      !product.presentationAssets.some(a => a.role === 'product.screenshot') ||
      !['privacy', 'support', 'documentation', 'publisherContact', 'securityContact'].every(k =>
        typeof raw.support?.[k] === 'string' && /^https:\/\/[a-z\d.-]+\.[a-z]{2,}(?:\/[^\s]*)?$/i.test(raw.support[k]) &&
        !/example\.(com|org|net)/i.test(raw.support[k])))) {
    return invalid('Beta requires a reviewed beta version, release notes, final artwork, a screenshot and support links. Private development builds cannot be promoted here.')
  }
  // The adapter currently carries no extra permissions, server or game logic.
  if (beta && (product.backendMode !== 'none' || product.permissions.length || product.jobs.length ||
      product.secrets.length || product.entitlements.length || raw.gameRuntime || raw.distribution ||
      raw.frontend.reactNative.collections?.length || raw.frontend.reactNative.capabilities?.required?.length ||
      raw.frontend.reactNative.capabilities?.optional?.length)) {
    return invalid('This beta requires capabilities beyond the frontend-only adapter')
  }

  const paths = new Set<string>()
  const include = (path: unknown, root: string) => {
    if (typeof path !== 'string' || !path.startsWith(root) || path.length > 92 ||
        !path.split('/').every(part => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part)) ||
        paths.size >= 96 || paths.has(path)) return invalid('Unsafe, repeated or excessive package inventory')
    paths.add(path)
  }
  for (const meta of raw.frontend.reactNative.files) include(meta.path, 'frontend/react-native/')
  for (const path of new Set(product.presentationAssets.map(a => a.path))) include(path, 'assets/')
  const records = raw.backend?.records ?? []
  if (!Array.isArray(records)) return invalid('Invalid schema inventory')
  for (const record of records) include(record?.schemaPath, 'schemas/')
  const files = await snapshot.read([...paths])
  if (files.size !== paths.size || [...paths].some(path => !files.has(path))) return invalid('Incomplete main tree')
  if (verifyStudioInventory(product, path => files.get(path) ?? null).length) return invalid('React Native bundle or inventory mismatch')
  try {
    verifyPresentationAssetBytes(product.presentationAssets, product.presentationAssets.map(({path}) => ({path, bytes: files.get(path)!})))
  } catch { return invalid('Invalid presentation assets') }
  // Bind the checkout and preserve all publisher-authored visibility and channel fields.
  raw.source.commit = commit
  const manifest = json(raw)
  if (!ingestProductManifest({filename: manifestPath, bytes: manifest}).ok) return invalid('Invalid source binding')
  files.set(manifestPath, manifest)
  files.set('package.json', json({name: productId.replaceAll('.', '-'), version, private: true}))
  const builder = 'modula.studio.main.1'
  const source = {builder, repository, repositoryId, branch: 'main', commit, manifestSha256: studioDigest(original)}
  files.set('main.json', json(source))
  // Internal release reference only. No GitHub tag, release, upload or mutation.
  const releaseTag = mainPrefix + commit + '-' + studioDigest(json({source, productId, publisherId, kind, licenceEvidence, firstParty}))
  const packageFile = productId + '-' + version + '.tgz'
  if (beta) {
    const adapter = releaseAdapter({kind, productId, publisherId, version, title, notes, repository},
      {commit, licenceEvidence, firstParty}, releaseTag, packageFile)
    files.set('module.manifest.json', json(adapter))
  }
  const entries = [...files.keys()].sort().map(path => ({path, bytes: files.get(path)!}))
  const hashes = Object.fromEntries(entries.map(({path, bytes}) => [path, studioDigest(bytes)]))
  entries.push({path: 'hashes.json', bytes: json({algorithm: 'sha256', files: hashes})})
  const archive = deterministicTarGz(entries)
  const packageBytes = beta ? deterministicTarGz(entries.map(file => ({...file, path: 'package/' + file.path}))) : null
  const provenance = packageBytes ? json({productId, version, repository, releaseTag, releaseCommit: commit,
    packageFile, packageChecksum: studioDigest(packageBytes), productManifestChecksum: studioDigest(manifest),
    signature: null, builder, source}) : null
  return {commit, archive, packageBytes, packageFile, provenance, releaseTag, version, channel, title}
}
