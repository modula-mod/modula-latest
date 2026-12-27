import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {ingestProductManifest} from '@modula/greenfield-product-standard'
import {createDefaultModuleSectionVersions, manifestChecksum, type GreenfieldModuleManifest} from '@modula/greenfield-module-manifest'
import {deterministicTarGz} from '../forge/codegen-shared.js'
import {GreenfieldModuleManifestService} from '../modules/manifest-service.js'
import {verifyStudioInventory} from '../product-standard/rn-inventory.js'
import {consoleError} from './release-job-core.js'

export const studioDigest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const stamp = (bytes: Buffer) => ({sha256: studioDigest(bytes), sizeBytes: bytes.length})
const marker = 'MODULA_STUDIO_CHECKLIST_1'
const invalid = (message: string): never => consoleError('INVALID_REQUEST', message)

export type StudioRecipe = {
  kind: 'panel' | 'module'; productId: string; publisherId: string; version: string
  title: string; items: string[]; repository: string; contact: string; notes: string
}

// The Debug host requires three numeric components. Only an unsigned,
// private preview can use this reserved version. All release calls stay beta-only.
const betaVersion = /^(?:0|[1-9]\d{0,6})(?:\.(?:0|[1-9]\d{0,6})){2}-beta\.(?:0|[1-9]\d{0,6})$/
export function parseStudioRecipe(value: unknown, channel: 'private' | 'beta' = 'beta'): StudioRecipe {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('Enter package details')
  const obj = value as Record<string, unknown>
  const field = (key: string, limit: number, pattern: RegExp) => {
    const raw = obj[key]
    if (typeof raw !== 'string' || raw !== raw.trim() || raw.length > limit || !pattern.test(raw)) return invalid('Check ' + key)
    return raw
  }
  const text = /^[^\p{C}]+$/u
  if (Object.keys(obj).sort().join() !== 'contact,items,kind,notes,productId,publisherId,repository,title,version') return invalid('Unexpected package fields')
  if (obj.kind !== 'module' && obj.kind !== 'panel') return invalid('Choose module or panel')
  if (!Array.isArray(obj.items) || !obj.items.length || obj.items.length > 32 ||
      obj.items.some(item => typeof item !== 'string' || item.trim() !== item || !text.test(item) || item.length > 140)) {
    return invalid('Add 1–32 rows of up to 140 characters')
  }
  const repository = field('repository', 140, /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$/i)
  if (repository.includes('..') || repository.endsWith('.git')) return invalid('Use owner/repo')
  return {
    kind: obj.kind, repository, items: obj.items.slice(),
    productId: field('productId', 96, /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/),
    publisherId: field('publisherId', 96, /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/),
    version: channel === 'private' && obj.version === '0.0.0' ? '0.0.0' : field('version', 42, betaVersion),
    title: field('title', 72, text), contact: field('contact', 180, /^[^\p{C}]*$/u),
    notes: field('notes', 500, /^[^\p{C}]*$/u),
  }
}

export function checkBeta(input: StudioRecipe) {
  if (!betaVersion.test(input.version)) return invalid('Choose a beta version before preparing a release')
  if (!/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s]*)?$/i.test(input.contact) || /example\.(com|org|net)/i.test(input.contact)) {
    return invalid('Supply a real HTTPS page with support, privacy, documentation and contact details')
  }
  if (input.notes.length < 20 || /generated|not published|TODO|scaffold/i.test(input.notes)) return invalid('Describe this beta in at least 20 characters')
}

export async function studioTemplate() {
  const path = process.env.MODULA_STUDIO_TEMPLATE_FILE
  const hash = process.env.MODULA_STUDIO_TEMPLATE_SHA256
  const bytes = path && hash ? await readFile(path).catch(() => null) : null
  if (!bytes || bytes.length > 8_000_000 || studioDigest(bytes) !== hash) {
    return consoleError('SIGNING_NOT_CONFIGURED', 'Studio needs a verified React Native template')
  }
  return bytes
}

type Source = {commit: string; firstParty: boolean; licenceEvidence: string}
type Inventory = {path: string; sha256: string; sizeBytes: number}

/** Rebuild both formats from the same immutable template. No client-supplied
 * JS, subprocess, user path, Git checkout or dependency resolution. */
export function buildStudioPackage(input: StudioRecipe, template: Buffer, source?: Source) {
  if (source) checkBeta(input)
  const {raw, files, pin} = JSON.parse(template.toString('utf8'))
  const rn = raw.frontend.reactNative
  const content = new Map<string, Buffer>()
  const encoded = encodeURIComponent(JSON.stringify({title: input.title, items: input.items}))
    .replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16))
  for (const [path, base64] of Object.entries(files as Record<string, string>)) {
    const bytes = Buffer.from(base64, 'base64')
    if (path.endsWith('/index.tsx') || path.endsWith('.js')) {
      const parts = bytes.toString('utf8').split(marker)
      if (parts.length !== 2) return consoleError('SIGNING_NOT_CONFIGURED', 'Invalid checklist template')
      content.set(path, Buffer.from(parts.join(encoded)))
    } else content.set(path, bytes)
  }
  const restamp = (file: Inventory) => Object.assign(file, stamp(content.get(file.path)!))
  rn.kind = input.kind
  for (const bundle of Object.values(rn.bundles) as Inventory[]) restamp(bundle)
  const buildPath = 'frontend/react-native/build.json'
  const metadata = JSON.parse(content.get(buildPath)!.toString())
  metadata.sourceFiles.forEach(restamp)
  metadata.bundles = rn.bundles
  content.set(buildPath, json(metadata))
  rn.files.forEach(restamp)
  const frontendSha256 = studioDigest(['ios', 'android', 'web'].map(platform => {
    const bundle = rn.bundles[platform]
    return platform + ' ' + bundle.sha256 + ' ' + bundle.sizeBytes + '\n'
  }).join(''))
  const {publisherId, productId, version, kind, repository, title, contact} = input
  const description = input.notes || 'Interactive checklist with session-only progress.'
  raw.identity = {kind, id: productId, displayName: title, description, version,
    status: source ? 'beta' : 'development', visibility: source ? 'beta' : 'private'}
  raw.publisher = {id: publisherId, displayName: publisherId}
  raw.source = {provider: 'github', repository, manifestPath: 'modula.product.json'}
  raw.support = contact ? {documentation: contact, support: contact, securityContact: contact, privacy: contact, publisherContact: contact} : {}
  const asset = (key: string, role: string, width: number, height: number) => {
    const path = 'assets/' + key + '.png'
    return {path, width, height, role, mediaType: 'image/png', sha256: studioDigest(content.get(path)!), developmentAsset: false}
  }
  raw.presentation = {icon: asset('icon', 'product.icon', 512, 512), cover: asset('cover', 'product.cover', 1200, 630),
    screenshots: [{...asset('help', 'product.screenshot', 780, 960), alt: 'Checklist help showing how to tick and reset items.'}]}
  raw.release = {builder: 'modula.studio.checklist.1', channel: source ? 'beta' : 'development', notes: description,
    provenance: {frontendSha256, generatorCommit: pin, templateSha256: studioDigest(template)}}
  const manifest = json(raw)
  content.set('modula.product.json', manifest)
  content.set('package.json', json({name: productId.replaceAll('.', '-'), version, private: true}))
  content.set('studio.json', json(input))
  const parsed = ingestProductManifest({filename: 'modula.product.json', bytes: manifest})
  if (!parsed.ok || !parsed.product) return invalid(parsed.diagnostics.map(item => item.message).join(', '))
  const errors = verifyStudioInventory(parsed.product, path => content.get(path) ?? null)
  if (errors.length) return invalid(errors.join(', '))
  const releaseTag = productId + '-v' + version
  const packageFile = productId + '-' + version + '.tgz'
  if (source) {
    const adapter = releaseAdapter(input, source, releaseTag, packageFile)
    content.set('module.manifest.json', json(adapter))
  }
  const entries = [...content.keys()].sort().map(path => ({path, bytes: content.get(path)!}))
  const hashes = Object.fromEntries(entries.map(({path, bytes}) => [path, studioDigest(bytes)]))
  entries.push({path: 'hashes.json', bytes: json({algorithm: 'sha256', files: hashes})})
  const archive = deterministicTarGz(entries)
  const packageBytes = source ? deterministicTarGz(entries.map(file => ({...file, path: 'package/' + file.path}))) : null
  const provenance = source && packageBytes ? json({productId, version, repository, releaseTag, releaseCommit: source.commit,
    packageFile, packageChecksum: studioDigest(packageBytes), productManifestChecksum: studioDigest(manifest),
    signature: null, builder: raw.release.builder, templateSha256: studioDigest(template)}) : null
  return {archive, packageBytes, packageFile, provenance, releaseTag, frontendSha256}
}

export function releaseAdapter(input: Pick<StudioRecipe, 'version' | 'publisherId' | 'productId' | 'title' | 'notes' | 'repository' | 'kind'>, source: Source, releaseTag: string, releaseAssetName: string) {
  const {version, publisherId, productId, title, notes, repository} = input
  const manifest = {
    manifestVersion: 2, standardVersion: '2.1.0', sectionVersions: createDefaultModuleSectionVersions(),
    moduleId: productId, version, name: title, description: notes,
    publisher: {publisherId, displayName: publisherId},
    source: {provider: 'github', repository, commit: source.commit, manifestPath: 'module.manifest.json', releaseTag, releaseAssetName},
    license: {status: source.firstParty ? 'firstParty' : 'verified', evidenceIds: [source.licenceEvidence]},
    trust: {requestedLevel: source.firstParty ? 'firstParty' : 'verifiedPublisher'},
    compatibility: {minimumGreenfieldVersion: '0.1.0', minimumModulaHostVersion: '1.0.0', protocolVersions: ['greenfield.v1'], platforms: ['server', 'web', 'ios', 'android']},
    permissions: [],
    dependencies: [],
    contributions: {},
    dependencyGraph: {version: '2.0.0', requires: [], optional: [], recommended: [], conflicts: [], replaces: [], provides: []},
    capabilityDiscovery: {version: '2.0.0'},
    serviceRegistry: {version: '2.0.0', items: []},
    apiRegistry: {version: '2.0.0', items: []},
    hookRegistry: {version: '2.0.0', items: []},
    permissionModel: {version: '2.0.0', categories: {}},
    jobRegistry: {version: '2.0.0', items: []},
    storageModel: {version: '2.0.0', items: []},
    widgetRegistry: {version: '2.0.0', items: []},
    navigationRegistry: {version: '2.0.0', items: []},
    uiContributions: {version: '2.0.0', items: []},
    eventBus: {version: '2.0.0', items: []},
    extensionProduct: {
      version,
      kind: input.kind,
      targets: [],
      extensionPoints: [],
      contributions: [],
      retention: {defaultMode: 'KEEP_DATA', supportsUserChoice: true},
      graphPolicy: {maxDepth: 16, maxNodes: 256},
    },
    integrity: {manifestSha256: ''},
  } as GreenfieldModuleManifest
  manifest.integrity.manifestSha256 = manifestChecksum(manifest)
  return new GreenfieldModuleManifestService().parse(manifest)
}
