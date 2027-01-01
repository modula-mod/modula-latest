import {createHash, randomUUID} from 'node:crypto'
import {ingestProductManifest, validateThemeArtifact, type NormalizedMpsProduct} from '@modula/greenfield-product-standard'
import {isSupportedModulePermission, manifestChecksum, type GreenfieldModuleManifest, type GreenfieldModulePermission} from '@modula/greenfield-module-manifest'
import {gubicEngineAllowsGraphics, isGubicEngine} from '@modula/greenfield-module-registry-contracts'
import type {ModulaDb} from '../database/client.js'
import {verifyStudioInventory} from '../product-standard/rn-inventory.js'
import {readTarGz, TarGzError, type TarEntries} from '../lib/tar-gz.js'
import {GreenfieldMpsIngestService, verifyPresentationAssetBytes} from '../product-standard/ingest-service.js'
import type {GreenfieldModuleReleaseRecord} from './module-domain.js'
import {moduleError} from './module-errors.js'
import {parseReleaseChannel, type GreenfieldReleaseChannel} from './release-channel.js'
import {GreenfieldModuleManifestService} from './manifest-service.js'
import {GreenfieldModuleReleaseService, type GreenfieldModuleReleaseEvidence} from './release-service.js'
import {GreenfieldRegistryAuthorityService, type RegistryAuthorityConfig} from './registry-authority-service.js'
import {assertWebGameContentPolicy, WebGameContentPolicyError} from '../gubic/web-game-csp.js'

/**
 * Automated GitHub release ingestion. Given a repository and an immutable
 * release tag, the registry itself fetches the release package and its
 * provenance sidecar, verifies every digest and identity server-side, and only
 * then imports, verifies, (optionally) publishes and ingests the release.
 * Replaces the manual-checkout publish-mps-products.ts flow.
 */
export type GithubReleaseAsset = {name: string; size: number; apiUrl: string; digest: string | null}
export type GithubRelease = {tagName: string; draft: boolean; prerelease: boolean; assets: GithubReleaseAsset[]}

export type GithubReleaseListing = GithubRelease & {name: string | null; publishedAt: string | null}

export interface GithubReleaseSource {
  getRelease(repository: string, tag: string): Promise<GithubRelease>
  /** Metadata-only listing of recent releases (no asset downloads). Optional for older sources. */
  listReleases?(repository: string, limit: number): Promise<GithubReleaseListing[]>
  resolveTagCommit(repository: string, tag: string): Promise<string>
  downloadAsset(asset: GithubReleaseAsset, maxBytes: number): Promise<Buffer>
}

export const GITHUB_SYNC_LIMITS = {
  maxPackageBytes: 50 * 1024 * 1024,
  maxUncompressedBytes: 200 * 1024 * 1024,
  maxProvenanceBytes: 256 * 1024,
  /** Every accepted package must be retained for immutable distribution. */
  maxStoredPackageBytes: 50 * 1024 * 1024,
}

const DOWNLOAD_HOSTS = new Set(['api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'github-releases.githubusercontent.com'])

/**
 * Bounds for GitHub sync fetches. Node's fetch has no default timeout, so
 * without these a hung api.github.com connection or a slow-drip CDN response
 * stalls the sync request -- and the worker/API handler behind it -- forever.
 *
 * API calls are small JSON metadata reads; GitHub answers those in well under
 * a second at p95, so 30 seconds is generous for transient slowness while
 * still bounding a hung connection far below any handler timeout. Asset
 * downloads move up to 50 MiB from the CDN, so they get 120 seconds: enough
 * for a slow-but-alive transfer (about 0.5 MiB/s) and a hard stop for a stall.
 */
export const GITHUB_SYNC_TIMEOUTS = {
  /** Metadata reads against api.github.com (getRelease, listReleases, resolveTagCommit). */
  apiMs: 30_000,
  /** Whole asset download, redirects and body streaming included. */
  downloadMs: 120_000,
} as const

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
}

/**
 * Races a body read against the fetch timeout signal. fetch itself honours the
 * signal for the request, but a body that stalls after headers arrive needs
 * the same bound applied to the read. An abort surfaces as VALIDATION_FAILED,
 * the same code every other negative sync path uses, so sync() records it in
 * greenfield_module_sync_failures and the route returns a 400 failure envelope
 * instead of a generic SERVER_ERROR.
 */
async function readBodyWithTimeout<T>(promise: Promise<T>, signal: AbortSignal, timeoutMessage: string): Promise<T> {
  if (signal.aborted) throw moduleError('VALIDATION_FAILED', timeoutMessage)
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(moduleError('VALIDATION_FAILED', timeoutMessage))
    signal.addEventListener('abort', onAbort, {once: true})
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(isAbortError(error) ? moduleError('VALIDATION_FAILED', timeoutMessage) : error)
      },
    )
  })
}

export class HttpGithubReleaseSource implements GithubReleaseSource {
  private readonly token: string | null
  private readonly fetchImpl: typeof fetch
  private readonly apiTimeoutMs: number
  private readonly downloadTimeoutMs: number
  constructor(options: {token?: string | null; fetchImpl?: typeof fetch; apiTimeoutMs?: number; downloadTimeoutMs?: number} = {}) {
    this.token = options.token?.trim() || null
    this.fetchImpl = options.fetchImpl ?? fetch
    this.apiTimeoutMs = options.apiTimeoutMs ?? GITHUB_SYNC_TIMEOUTS.apiMs
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? GITHUB_SYNC_TIMEOUTS.downloadMs
  }

  async getRelease(repository: string, tag: string): Promise<GithubRelease> {
    const body = await this.api(`/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`) as any
    return {
      tagName: String(body.tag_name ?? ''),
      draft: Boolean(body.draft),
      prerelease: Boolean(body.prerelease),
      assets: (Array.isArray(body.assets) ? body.assets : []).map((asset: any) => ({
        name: String(asset.name ?? ''),
        size: Number(asset.size ?? 0),
        apiUrl: String(asset.url ?? ''),
        digest: typeof asset.digest === 'string' ? asset.digest : null,
      })),
    }
  }

  async listReleases(repository: string, limit: number): Promise<GithubReleaseListing[]> {
    const perPage = Math.max(1, Math.min(100, Math.floor(limit)))
    const body = await this.api(`/repos/${normalizeRepository(repository)}/releases?per_page=${perPage}`) as any
    return (Array.isArray(body) ? body : []).map((release: any) => ({
      tagName: String(release.tag_name ?? ''),
      name: typeof release.name === 'string' ? release.name : null,
      draft: Boolean(release.draft),
      prerelease: Boolean(release.prerelease),
      publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
      assets: (Array.isArray(release.assets) ? release.assets : []).map((asset: any) => ({
        name: String(asset.name ?? ''),
        size: Number(asset.size ?? 0),
        apiUrl: String(asset.url ?? ''),
        digest: typeof asset.digest === 'string' ? asset.digest : null,
      })),
    }))
  }

  async resolveTagCommit(repository: string, tag: string): Promise<string> {
    let object = ((await this.api(`/repos/${repository}/git/ref/tags/${encodeURIComponent(tag)}`)) as any).object
    for (let depth = 0; depth < 5 && object?.type === 'tag'; depth += 1) {
      object = ((await this.api(`/repos/${repository}/git/tags/${object.sha}`)) as any).object
    }
    if (object?.type !== 'commit' || typeof object.sha !== 'string') throw moduleError('VALIDATION_FAILED', `Tag ${tag} does not resolve to a commit`)
    return object.sha
  }

  async downloadAsset(asset: GithubReleaseAsset, maxBytes: number): Promise<Buffer> {
    if (asset.size > maxBytes) throw moduleError('VALIDATION_FAILED', `Release asset ${asset.name} exceeds ${maxBytes} bytes`)
    // One deadline for the whole download: every redirect hop and the body
    // stream share it, so a slow-drip redirect chain cannot stretch the wait.
    const signal = AbortSignal.timeout(this.downloadTimeoutMs)
    const timeoutMessage = `Release asset ${asset.name} download timed out after ${this.downloadTimeoutMs / 1000} seconds`
    let url = asset.apiUrl
    for (let hop = 0; hop < 5; hop += 1) {
      const parsed = new URL(url)
      if (parsed.protocol !== 'https:' || !DOWNLOAD_HOSTS.has(parsed.hostname)) throw moduleError('VALIDATION_FAILED', `Refusing to download release asset from ${parsed.hostname}`)
      const headers: Record<string, string> = {accept: 'application/octet-stream', 'user-agent': 'modula-registry-sync'}
      // Credentials go to the GitHub API only, never to redirected CDN hosts.
      if (this.token && parsed.hostname === 'api.github.com') headers.authorization = `Bearer ${this.token}`
      let response: Response
      try {
        response = await this.fetchImpl(url, {headers, redirect: 'manual', signal})
      } catch (error) {
        if (isAbortError(error)) throw moduleError('VALIDATION_FAILED', timeoutMessage)
        throw error
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        if (!location) throw moduleError('VALIDATION_FAILED', 'Release asset redirect has no location')
        url = new URL(location, url).toString()
        continue
      }
      if (!response.ok) throw moduleError('NOT_FOUND', `Release asset ${asset.name} download failed (${response.status})`)
      const declared = Number(response.headers.get('content-length') ?? 0)
      if (declared > maxBytes) throw moduleError('VALIDATION_FAILED', `Release asset ${asset.name} exceeds ${maxBytes} bytes`)
      return this.readAssetBody(response, asset, maxBytes, signal, timeoutMessage)
    }
    throw moduleError('VALIDATION_FAILED', 'Too many redirects downloading release asset')
  }

  /**
   * Streams the asset body with a running byte count, aborting as soon as the
   * limit is crossed instead of buffering the whole body and checking after.
   * A missing or lying content-length can no longer smuggle an oversize body
   * into memory: the stream is cancelled at the first chunk past maxBytes.
   */
  private async readAssetBody(response: Response, asset: GithubReleaseAsset, maxBytes: number, signal: AbortSignal, timeoutMessage: string): Promise<Buffer> {
    const reader = response.body?.getReader()
    if (!reader) {
      // Fetch implementations without a stream body (minimal stubs): the
      // declared content-length was already checked above, so this stays
      // bounded by the header.
      const bytes = Buffer.from(await readBodyWithTimeout(response.arrayBuffer(), signal, timeoutMessage))
      if (bytes.length > maxBytes) throw moduleError('VALIDATION_FAILED', `Release asset ${asset.name} exceeds ${maxBytes} bytes`)
      return bytes
    }
    const chunks: Buffer[] = []
    let total = 0
    try {
      for (;;) {
        const {done, value} = await readBodyWithTimeout(reader.read(), signal, timeoutMessage)
        if (done) break
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw moduleError('VALIDATION_FAILED', `Release asset ${asset.name} exceeds ${maxBytes} bytes`)
        }
        chunks.push(Buffer.from(value))
      }
    } catch (error) {
      // A stalled read leaves a read request pending; cancel it so the lock
      // can be released and the error below is the one that propagates.
      await reader.cancel().catch(() => {})
      throw error
    } finally {
      try { reader.releaseLock() } catch { /* abandoned stream; the original error stands */ }
    }
    return Buffer.concat(chunks, total)
  }

  private async api(path: string): Promise<unknown> {
    const headers: Record<string, string> = {accept: 'application/vnd.github+json', 'user-agent': 'modula-registry-sync', 'x-github-api-version': '2022-11-28'}
    if (this.token) headers.authorization = `Bearer ${this.token}`
    const signal = AbortSignal.timeout(this.apiTimeoutMs)
    const timeoutMessage = `GitHub API request timed out after ${this.apiTimeoutMs / 1000} seconds`
    let response: Response
    try {
      response = await this.fetchImpl(`https://api.github.com${path}`, {headers, signal})
    } catch (error) {
      if (isAbortError(error)) throw moduleError('VALIDATION_FAILED', timeoutMessage)
      throw error
    }
    if (response.status === 404) throw moduleError('NOT_FOUND', 'GitHub release or tag not found')
    if (!response.ok) throw moduleError('VALIDATION_FAILED', `GitHub API request failed (${response.status})`)
    return readBodyWithTimeout(response.json(), signal, timeoutMessage)
  }
}

export type GithubSyncRequest = {repository: string; releaseTag: string; publish?: boolean; dryRun?: boolean}

export type VerifiedGithubRelease = {
  productId: string
  version: string
  repository: string
  releaseTag: string
  releaseCommit: string
  packageFile: string
  packageSha256: string
  packageBytes: Buffer
  mpsBytes: Buffer
  manifest: GreenfieldModuleManifest
  frontend: {path: string; bytes: Buffer} | null
  game: {path: string; bytes: Buffer; sha256: string} | null
  optionalPackage: {path: string; bytes: Buffer; sha256: string; mediaType: string; sharing: 'public-immutable' | 'account-private'} | null
  schemas: Array<{path: string; bytes: Buffer}>
  assets: Array<{path: string; bytes: Buffer}>
  evidence: GreenfieldModuleReleaseEvidence
  checks: string[]
}

export class GreenfieldGithubReleaseSyncService {
  private readonly registryAuthority: GreenfieldRegistryAuthorityService | null

  constructor(
    private readonly db: ModulaDb,
    private readonly source: GithubReleaseSource,
    authorityConfig: RegistryAuthorityConfig | null = null,
  ) {
    this.registryAuthority = authorityConfig ? new GreenfieldRegistryAuthorityService(db, authorityConfig) : null
  }

  /** Fetches and verifies a release without touching the database. */
  async fetchVerified(input: GithubSyncRequest): Promise<VerifiedGithubRelease> {
    const repository = normalizeRepository(input.repository)
    const releaseTag = normalizeTag(input.releaseTag)
    const checks: string[] = []
    const release = await this.source.getRelease(repository, releaseTag)
    if (release.tagName !== releaseTag) throw moduleError('VALIDATION_FAILED', 'GitHub returned a different release tag')
    if (release.draft) throw moduleError('VALIDATION_FAILED', 'Draft releases cannot be ingested')
    const provenanceAsset = release.assets.find(asset => asset.name === `${releaseTag}.provenance.json`)
    if (!provenanceAsset) throw moduleError('VALIDATION_FAILED', `Release is missing ${releaseTag}.provenance.json`)
    const provenanceBytes = await this.source.downloadAsset(provenanceAsset, GITHUB_SYNC_LIMITS.maxProvenanceBytes)
    assertAssetDigest(provenanceAsset, provenanceBytes)
    const provenance = parseProvenance(provenanceBytes)
    if (provenance.repository.toLowerCase() !== repository.toLowerCase()) throw moduleError('VALIDATION_FAILED', 'Provenance repository does not match the requested repository')
    if (provenance.releaseTag !== releaseTag) throw moduleError('VALIDATION_FAILED', 'Provenance release tag does not match the requested tag')
    checks.push('provenance.identity')

    const tagCommit = await this.source.resolveTagCommit(repository, releaseTag)
    if (tagCommit !== provenance.releaseCommit) throw moduleError('VALIDATION_FAILED', `Tag ${releaseTag} resolves to ${tagCommit}, provenance claims ${provenance.releaseCommit}`)
    checks.push('tag.commit')

    const packageAsset = release.assets.find(asset => asset.name === provenance.packageFile)
    if (!packageAsset) throw moduleError('VALIDATION_FAILED', `Release is missing package ${provenance.packageFile}`)
    if (packageAsset.digest && packageAsset.digest !== `sha256:${provenance.packageChecksum}`) throw moduleError('VALIDATION_FAILED', 'GitHub asset digest does not match the provenance package checksum')
    const packageBytes = await this.source.downloadAsset(packageAsset, GITHUB_SYNC_LIMITS.maxPackageBytes)
    return this.verifyPackage(repository, releaseTag, provenance, packageBytes, checks)
  }

  /** For the release preparer only. Never accept these bytes from an HTTP upload
   * or a sync request. Its read-only builder independently observed main. */
  verifyMainBuild(input: {repository: string; releaseTag: string; commit: string; provenance: Buffer; packageBytes: Buffer}) {
    const {repository, releaseTag, commit, packageBytes} = input
    const provenance = parseProvenance(input.provenance)
    if (provenance.signature || provenance.repository !== repository || provenance.releaseTag !== releaseTag ||
        provenance.releaseCommit !== commit || !/^modula-main-[a-f0-9]{40}-[a-f0-9]{64}$/.test(releaseTag) ||
        !releaseTag.startsWith('modula-main-' + commit + '-') || packageBytes.length > GITHUB_SYNC_LIMITS.maxPackageBytes ||
        input.provenance.length > GITHUB_SYNC_LIMITS.maxProvenanceBytes) {
      throw moduleError('VALIDATION_FAILED', 'Main build provenance mismatch')
    }
    const result = this.verifyPackage(repository, releaseTag, provenance, packageBytes, ['provenance.identity', 'main.commit'])
    if (!result.checks.includes('reactNative.bundles') || releaseChannelFromMps(result.mpsBytes) !== 'beta' ||
        JSON.parse(result.mpsBytes.toString()).source.commit !== commit) {
      throw moduleError('VALIDATION_FAILED', 'Expected a main-bound React Native beta')
    }
    return result
  }

  private verifyPackage(repository: string, releaseTag: string, provenance: Provenance, packageBytes: Buffer, checks: string[]): VerifiedGithubRelease {
    const packageSha256 = sha256(packageBytes)
    if (packageSha256 !== provenance.packageChecksum) throw moduleError('VALIDATION_FAILED', 'Release package checksum does not match provenance')
    checks.push('package.sha256')

    let entries: TarEntries
    try {
      entries = readTarGz(packageBytes, {maxUncompressedBytes: GITHUB_SYNC_LIMITS.maxUncompressedBytes})
    } catch (error) {
      if (error instanceof TarGzError) throw moduleError('VALIDATION_FAILED', error.message)
      throw error
    }
    const file = (path: string) => entries.get(`package/${path}`) ?? null
    const mpsBytes = file('modula.product.json')
    if (!mpsBytes) throw moduleError('VALIDATION_FAILED', 'Release package has no modula.product.json (MPS is canonical)')
    const manifestBytes = file('module.manifest.json')
    if (!manifestBytes) throw moduleError('VALIDATION_FAILED', 'Release package has no module.manifest.json adapter')
    if (provenance.productManifestChecksum && sha256(mpsBytes) !== provenance.productManifestChecksum) throw moduleError('VALIDATION_FAILED', 'modula.product.json checksum does not match provenance')
    checks.push('productManifest.sha256')

    const parsedProduct = ingestProductManifest({filename: 'modula.product.json', bytes: mpsBytes})
    if (!parsedProduct.ok || !parsedProduct.product) {
      throw moduleError('VALIDATION_FAILED', parsedProduct.diagnostics.map(item => `${item.code}: ${item.message}`).join('; ') || 'Invalid modula.product.json')
    }
    const product = parsedProduct.product
    if (product.frontendMode === 'react-native') {
      if (!product.reactNative) throw moduleError('VALIDATION_FAILED', 'Missing React Native inventory')
      const errors = verifyStudioInventory(product, file)
      if (errors.length) throw moduleError('VALIDATION_FAILED', errors.join('; '))
      checks.push('reactNative.bundles')
    }
    const mps = JSON.parse(mpsBytes.toString('utf8')) as Record<string, any>
    // Channel honesty: a missing or unknown MPS channel fails here, before
    // any import; `development` is `dev`, never `stable`.
    releaseChannelFromMps(mpsBytes)
    checks.push('release.channel')

    let manifest: GreenfieldModuleManifest
    try {
      manifest = new GreenfieldModuleManifestService().parse(JSON.parse(manifestBytes.toString('utf8')))
    } catch (error) {
      throw moduleError('VALIDATION_FAILED', `module.manifest.json is invalid: ${(error as Error).message}`)
    }
    const computedManifestSha = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})
    if (manifest.integrity.manifestSha256 !== computedManifestSha || (provenance.greenfieldManifestChecksum && provenance.greenfieldManifestChecksum !== computedManifestSha)) {
      throw moduleError('VALIDATION_FAILED', 'Greenfield adapter manifest checksum does not match provenance')
    }
    checks.push('adapterManifest.sha256')

    const legacyBytes = file('modula.module.json')
    if (legacyBytes && provenance.standardManifestChecksum && sha256(legacyBytes) !== provenance.standardManifestChecksum) throw moduleError('VALIDATION_FAILED', 'modula.module.json checksum does not match provenance')
    assertAdapterConsistency({mps, product, manifest, legacy: legacyBytes ? parseJson(legacyBytes, 'modula.module.json') as Record<string, any> : null, provenance, repository, releaseTag})
    const adapterKind = manifest.manifestVersion === 2 ? String(manifest.extensionProduct?.kind) : null
    if (adapterKind === 'panel' && (!product.reactNative || product.kind !== 'panel')) {
      throw moduleError('VALIDATION_FAILED', 'Standalone panel adapter requires a React Native panel')
    }
    if (product.reactNative && (adapterKind !== product.kind ||
        manifest.source.commit !== provenance.releaseCommit || mps.source?.repository !== repository ||
        provenance.frontendArtifact || provenance.frontendChecksum)) {
      throw moduleError('VALIDATION_FAILED', 'React Native adapter or provenance does not match the release')
    }
    checks.push('identity.consistent')

    const frontendPath = product.frontendArtifact?.path ?? null
    if (provenance.frontendArtifact && frontendPath && provenance.frontendArtifact !== frontendPath) throw moduleError('VALIDATION_FAILED', 'Provenance frontend artifact path does not match modula.product.json')
    const frontendBytes = frontendPath ? file(frontendPath) : null
    if (frontendPath && !frontendBytes) throw moduleError('VALIDATION_FAILED', `Release package is missing frontend artifact ${frontendPath}`)
    if (frontendBytes && provenance.frontendChecksum && sha256(frontendBytes) !== provenance.frontendChecksum) throw moduleError('VALIDATION_FAILED', 'Frontend artifact checksum does not match provenance')
    if (frontendBytes) checks.push('frontend.sha256')

    // Web gameplay is a second, immutable release artifact. Validate the nested
    // archive before it can enter the installation-scoped distribution store.
    const gameRuntime = mps.gameRuntime as Record<string, any> | undefined
    let game: VerifiedGithubRelease['game'] = null
    if (gameRuntime?.type === 'web-mini-game') {
      assertWebGameRuntimeContract(gameRuntime, mps.distribution)
      const path = gameRuntime.artifact.path as string
      const digest = gameRuntime.artifact.sha256 as string
      const bytes = file(path)
      if (!bytes || bytes.length > 50 * 1024 * 1024 || sha256(bytes) !== digest) {
        throw moduleError('VALIDATION_FAILED', 'Web game artifact is missing, oversized, or has a mismatched digest')
      }
      verifyWebGameArchive(bytes, gameRuntime.engine)
      game = {path, bytes, sha256: digest}
      checks.push('game.archive')
    } else if (gameRuntime?.type === 'native-engine-content') {
      // A Unity content contract does not make this host Unity-capable.
      throw moduleError('VALIDATION_FAILED', 'Native engine content requires a separately accepted host')
    }

    const distribution = mps.distribution as Record<string, any> | undefined
    let optionalPackage: VerifiedGithubRelease['optionalPackage'] = null
    if (distribution) {
      const meta = distribution.artifact as Record<string, any> | undefined
      const path = meta?.path
      const digest = meta?.sha256
      if (distribution.schema !== 'modula.package.1' || !/^(?:module|panel|theme|web-runtime|game-content|model-data|asset-pack)$/.test(distribution.category ?? '') ||
          typeof path !== 'string' || !/^[a-f0-9]{64}$/.test(digest ?? '') ||
          !Number.isSafeInteger(meta?.compressedSizeBytes) || !Number.isSafeInteger(meta?.installedSizeEstimateBytes) ||
          !['public-immutable', 'account-private'].includes(distribution.sharing)) {
        throw moduleError('VALIDATION_FAILED', 'Optional package metadata is invalid')
      }
      assertPanelThemeOwnCategory(product, distribution.category)
      const bytes = file(path)
      if (!bytes || bytes.length !== meta!.compressedSizeBytes || sha256(bytes) !== digest) {
        throw moduleError('VALIDATION_FAILED', 'Optional package artifact is missing or has a mismatched size or digest')
      }
      if (distribution.category === 'game-content') {
        if (!game || game.sha256 !== digest || game.path !== path) {
          throw moduleError('VALIDATION_FAILED', 'Game content package must match the verified game archive')
        }
      } else if (distribution.category === 'module' || distribution.category === 'web-runtime' || distribution.category === 'asset-pack'
          || distribution.category === 'panel' || distribution.category === 'theme') {
        const files = verifyOptionalArchive(bytes, distribution.category)
        if (distribution.category === 'panel' || distribution.category === 'theme') {
          assertPanelThemeDistribution({category: distribution.category, product, distribution, frontendBytes, files})
          checks.push(`${distribution.category}.archive`)
        }
      } else if (/(?:^|\/)\S+\.(?:app|framework|dylib|so|dll|exe|node|ipa|wasm)$/i.test(path)) {
        throw moduleError('VALIDATION_FAILED', 'Native executable package artifacts are forbidden')
      }
      optionalPackage = {path, bytes, sha256: digest, mediaType: meta!.mediaType, sharing: distribution.sharing}
      checks.push('optional-package.sha256')
    }

    const schemaPaths = [...new Set(((mps.backend?.records ?? []) as Array<{schemaPath?: unknown}>).map(record => record.schemaPath).filter((path): path is string => typeof path === 'string'))]
    const schemas = schemaPaths.map(path => {
      const bytes = file(path)
      if (!bytes) throw moduleError('VALIDATION_FAILED', `Release package is missing schema ${path}`)
      return {path, bytes}
    })
    const assets = product.presentationAssets.flatMap(asset => {
      const bytes = file(asset.path)
      return bytes ? [{path: asset.path, bytes}] : []
    })
    verifyPresentationAssetBytes(product.presentationAssets, assets)
    if (assets.length) checks.push('presentation.assets')

    const evidence: GreenfieldModuleReleaseEvidence = {
      repository: manifest.source.repository,
      releaseTag,
      releaseCommit: provenance.releaseCommit,
      artifactSha256: packageSha256,
      manifestSha256: computedManifestSha,
      productManifestSha256: sha256(mpsBytes),
      frontendSha256: frontendBytes ? sha256(frontendBytes) : null,
      signature: provenance.signature ?? undefined,
    }
    return {
      productId: product.productId,
      version: product.version,
      repository,
      releaseTag,
      releaseCommit: provenance.releaseCommit,
      packageFile: provenance.packageFile,
      packageSha256,
      packageBytes,
      mpsBytes,
      manifest,
      frontend: frontendPath && frontendBytes ? {path: frontendPath, bytes: frontendBytes} : null,
      game,
      optionalPackage,
      schemas,
      assets,
      evidence,
      checks,
    }
  }

  async sync(input: GithubSyncRequest) {
    const runId = randomUUID()
    const startedAt = new Date()
    const dryRun = input.dryRun !== false
    if (!dryRun) await this.db.insertInto('greenfield_module_sync_runs').values({sync_run_id: runId, sync_source_id: null, status: 'running', started_at: startedAt, completed_at: null, summary: JSON.stringify({repository: input.repository, releaseTag: input.releaseTag, publish: Boolean(input.publish)}), created_at: startedAt}).execute()
    try {
      const verified = await this.fetchVerified(input)
      const releases = new GreenfieldModuleReleaseService(this.db)
      const existing = await releases.getRelease(verified.productId, verified.version)
      if (existing) assertStoredProvenance(verified, existing)
      const action = existing
        ? existing.releaseState === 'published' || existing.releaseState === 'superseded' ? 'backfill' : `continue-from-${existing.releaseState}`
        : 'import'
      const base = {
        productId: verified.productId,
        version: verified.version,
        repository: verified.repository,
        releaseTag: verified.releaseTag,
        releaseCommit: verified.releaseCommit,
        packageSha256: verified.packageSha256,
        signed: Boolean(verified.evidence.signature),
        checks: verified.checks,
        action,
      }
      if (dryRun) return {mode: 'DRY_RUN' as const, ...base}

      const applied = await this.applyVerified(verified, existing ?? null)
      let release = applied.release
      const channel = applied.channel
      if (input.publish && release.releaseState === 'verified') {
        if (!this.registryAuthority) throw moduleError('CAPABILITY_UNAVAILABLE', 'Registry publication authority is not configured')
        release = await this.registryAuthority.publishRelease(release.releaseId)
      }
      const summary = {...base, releaseId: release.releaseId, releaseState: release.releaseState, releaseChannel: channel, packageStored: true, assetsStored: verified.assets.length}
      await this.db.updateTable('greenfield_module_sync_runs').set({status: 'completed', completed_at: new Date(), summary: JSON.stringify(summary)}).where('sync_run_id', '=', runId).execute()
      return {mode: 'APPLIED' as const, syncRunId: runId, ...summary}
    } catch (error) {
      if (!dryRun) {
        const message = error instanceof Error ? error.message.slice(0, 2000) : 'sync failed'
        const code = typeof (error as {code?: unknown})?.code === 'string' ? (error as {code: string}).code : 'SYNC_FAILED'
        await this.db.updateTable('greenfield_module_sync_runs').set({status: 'failed', completed_at: new Date()}).where('sync_run_id', '=', runId).execute()
        await this.db.insertInto('greenfield_module_sync_failures').values({sync_failure_id: randomUUID(), sync_run_id: runId, repository: input.repository ?? null, code, message, retryable: code === 'NOT_FOUND', created_at: new Date()}).execute()
      }
      throw error
    }
  }

  /**
   * Imports (or continues) a fetched-and-verified release into the registry,
   * verifies it, stores the immutable package blob and ingests MPS. Never
   * publishes. Shared by sync() and the publisher release console runner.
   */
  async applyVerified(verified: VerifiedGithubRelease, existing?: GreenfieldModuleReleaseRecord | null) {
    return this.applyRegistryCandidate(verified, existing, true)
  }

  /**
   * Stores an unsigned, fully validated release as pendingReview. This does not
   * create approval or verified-signature state; those are separate database
   * authorities in migration 092.
   */
  async applyPendingSigningCandidate(verified: VerifiedGithubRelease, existing?: GreenfieldModuleReleaseRecord | null) {
    return this.applyRegistryCandidate(verified, existing, false)
  }

  /** Stores externally signed evidence as pending; only the restricted trust verifier may settle it. */
  async applyPendingSignatureCandidate(verified: VerifiedGithubRelease, existing?: GreenfieldModuleReleaseRecord | null) {
    return this.applyRegistryCandidate(verified, existing, false)
  }

  private async applyRegistryCandidate(verified: VerifiedGithubRelease, existing: GreenfieldModuleReleaseRecord | null | undefined, verifyPending: boolean) {
    // H1: pass the registry authority through so verifyRelease() can quarantine
    // (migration 094 requires an active QUARANTINE_AUTHORITY for the
    // quarantine row) instead of failing with a bare 42501. In contexts
    // without an authority (worker) this stays null, as before.
    const releases = new GreenfieldModuleReleaseService(this.db, this.registryAuthority)
    const current = existing === undefined ? await releases.getRelease(verified.productId, verified.version) : existing
    if (current) assertStoredProvenance(verified, current)
    const channel = releaseChannelFromMps(verified.mpsBytes)
    // A published or superseded release is never demoted or promoted by a
    // re-sync: a channel that disagrees with the stored one surfaces as a
    // conflict before any blob or ingestion row is written.
    if (current && (current.releaseState === 'published' || current.releaseState === 'superseded') && current.releaseChannel !== channel) {
      throw moduleError('CONFLICT', 'Published release channel is immutable')
    }
    let release = current ?? await releases.importPendingReview(verified.manifest, {...verified.evidence, releaseChannel: channel})
    if (release.releaseState === 'quarantined' || release.releaseState === 'revoked') throw moduleError('FORBIDDEN', `Release is ${release.releaseState}; sync will not change it`)
    await this.storePackageBlob(release.releaseId, verified)
    const ingested = await new GreenfieldMpsIngestService(this.db).ingest({
      filename: 'modula.product.json',
      bytes: verified.mpsBytes,
      releaseId: release.releaseId,
      frontend: verified.frontend,
      schemas: verified.schemas,
      assets: verified.assets,
      packageArtifact: verified.optionalPackage,
      distributionVerified: true,
    })
    if (!ingested || ingested.productId !== verified.productId || ingested.version !== verified.version) throw moduleError('VALIDATION_FAILED', 'MPS ingest did not persist the release')
    if (release.releaseState !== 'published' && release.releaseState !== 'superseded') {
      await this.db.updateTable('greenfield_module_releases').set({release_channel: channel}).where('release_id', '=', release.releaseId).execute()
    }
    if (verifyPending && release.releaseState === 'pendingReview') {
      if (verified.evidence.signature) {
        if (!this.registryAuthority) throw moduleError('CAPABILITY_UNAVAILABLE', 'Registry trust verifier is not configured')
        await this.registryAuthority.verifyPendingSignature(release.releaseId)
        release = (await releases.getRelease(verified.productId, verified.version))!
      } else {
        release = await releases.verifyRelease(verified.productId, verified.version)
      }
    }
    return {release, channel}
  }

  private async storePackageBlob(releaseId: string, verified: VerifiedGithubRelease) {
    if (verified.packageBytes.length > GITHUB_SYNC_LIMITS.maxStoredPackageBytes) {
      throw moduleError('VALIDATION_FAILED', 'Verified package exceeds the immutable distribution store limit')
    }
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_release_asset_blobs').values({
        sha256: verified.packageSha256,
        media_type: 'application/gzip',
        byte_size: verified.packageBytes.length,
        bytes: verified.packageBytes,
        created_at: new Date(),
      } as never).onConflict(oc => oc.column('sha256').doNothing()).execute()
      await trx.insertInto('greenfield_release_artifacts').values({
        artifact_id: `release:${releaseId}:module-package`,
        release_id: releaseId,
        kind: 'module-package',
        sha256: verified.packageSha256,
        filename: safeArtifactFilename(verified.packageFile),
        access_class: 'installation',
        required_for_offline_launch: true,
        created_at: new Date(),
      }).onConflict(oc => oc.column('artifact_id').doNothing()).execute()
      if (verified.game) {
        await trx.insertInto('greenfield_release_asset_blobs').values({
          sha256: verified.game.sha256,
          media_type: 'application/vnd.modula.game-web+tgz',
          byte_size: verified.game.bytes.length,
          bytes: verified.game.bytes,
          created_at: new Date(),
        } as never).onConflict(oc => oc.column('sha256').doNothing()).execute()
        await trx.insertInto('greenfield_release_artifacts').values({
          artifact_id: `release:${releaseId}:web-game`,
          release_id: releaseId,
          kind: 'asset',
          sha256: verified.game.sha256,
          filename: 'game.tgz',
          access_class: 'installation',
          required_for_offline_launch: true,
          created_at: new Date(),
        }).onConflict(oc => oc.column('artifact_id').doNothing()).execute()
      }
    })
  }
}

/**
 * Validates the signed `gameRuntime` contract of a `web-mini-game` release.
 * Accepted engines come from the shared GUBIC engine definition; anything
 * else (including Unity, Skia/CanvasKit or later-phase engines) is rejected.
 */
export function assertWebGameRuntimeContract(gameRuntime: Record<string, any>, distribution?: Record<string, any> | null): void {
  const path = gameRuntime.artifact?.path
  const digest = gameRuntime.artifact?.sha256
  if (path !== 'game/game.tgz' || !/^[a-f0-9]{64}$/.test(digest ?? '')
    || gameRuntime.artifact?.mediaType !== 'application/vnd.modula.game-web+tgz'
    || gameRuntime.entryPath !== 'index.html'
    || !['1.0.0', '1.1.0'].includes(gameRuntime.contractVersion)
    || !isGubicEngine(gameRuntime.engine)
    || typeof gameRuntime.engineVersion !== 'string' || !gameRuntime.engineVersion.trim()
    || gameRuntime.assetInventory !== 'game.files.json'
    || gameRuntime.compressedSizeLimitBytes !== 50 * 1024 * 1024
    || gameRuntime.minimumHostVersion !== '>=1.1.0'
    || gameRuntime.network !== 'none' || gameRuntime.offline !== true
    || !['any', 'portrait', 'landscape'].includes(gameRuntime.orientation)
    || !gubicEngineAllowsGraphics(gameRuntime.engine, gameRuntime.graphics)
    || typeof gameRuntime.touchControls !== 'string' || !gameRuntime.touchControls.trim()) {
    throw moduleError('VALIDATION_FAILED', 'Web game runtime artifact contract is invalid')
  }
  if (gameRuntime.contractVersion === '1.1.0' && (!gameRuntime.runtimeDependency?.packageId ||
      !gameRuntime.runtimeDependency?.versionRange ||
      !distribution?.dependencies?.some((dependency: any) =>
        dependency.packageId === gameRuntime.runtimeDependency.packageId &&
        dependency.versionRange === gameRuntime.runtimeDependency.versionRange))) {
    throw moduleError('VALIDATION_FAILED', 'Externalized game runtime is missing from the package dependency closure')
  }
}

/**
 * Verifies a signed `game/game.tgz`. `engine` is the `gameRuntime` contract
 * engine: `.wasm` members and the `'wasm-unsafe-eval'` CSP class are
 * admitted only when it is `retro-emulation`. Retro archives must also carry
 * an in-archive `game.json` pinning the emulator core (mGBA, MPL-2.0, no
 * bundled ROM) and must not contain a ROM or BIOS member.
 */
export function verifyWebGameArchive(bytes: Buffer, engine?: unknown): void {
  const allowWasm = engine === 'retro-emulation'
  if (bytes.length > 50 * 1024 * 1024) throw moduleError('VALIDATION_FAILED', 'Web game archive exceeds 50 MiB')
  let files: TarEntries
  try { files = readTarGz(bytes, {maxUncompressedBytes: 64 * 1024 * 1024, maxEntries: 512, strictUstar: true, allowWasm}) }
  catch (error) { throw moduleError('VALIDATION_FAILED', `Web game archive: ${(error as Error).message}`) }
  const inventoryBytes = files.get('game.files.json')
  const entry = files.get('index.html')
  if (!inventoryBytes || !entry) throw moduleError('VALIDATION_FAILED', 'Web game archive lacks inventory or entry document')
  const inventory = parseJson(inventoryBytes, 'game.files.json') as Record<string, any>
  if (inventory.schema !== 'modula.game-files.1' || !inventory.files || typeof inventory.files !== 'object' || Array.isArray(inventory.files)) {
    throw moduleError('VALIDATION_FAILED', 'Web game inventory is invalid')
  }
  const actual = [...files.keys()].filter(path => path !== 'game.files.json').sort()
  const listed = Object.keys(inventory.files).sort()
  if (JSON.stringify(actual) !== JSON.stringify(listed)) throw moduleError('VALIDATION_FAILED', 'Web game inventory does not match archive members')
  for (const path of actual) {
    if (path === '__runtime' || path.startsWith('__runtime/') ||
        path.split('/').some(part => !part || part === '.' || part === '..') ||
        /\.(?:dylib|so|dll|exe|node|ipa|a|o|jar|class|cs)$/i.test(path) ||
        (/\.wasm$/i.test(path) && !allowWasm) ||
        (allowWasm && isRomOrBiosMember(path)) ||
        hasNativeExecutableMagic(files.get(path)!)) {
      throw moduleError('VALIDATION_FAILED', `Unsafe web game member: ${path}`)
    }
    if (inventory.files[path] !== sha256(files.get(path)!)) throw moduleError('VALIDATION_FAILED', `Web game member digest mismatch: ${path}`)
  }
  assertRetroGameJson(files, engine)
  // Parsed CSP (exactly one effective meta element, directive-level policy),
  // no remote <script src>, and no eval()/new Function() in shipped scripts.
  try { assertWebGameContentPolicy(files, 'index.html', {allowWasm}) }
  catch (error) {
    if (error instanceof WebGameContentPolicyError) throw moduleError('VALIDATION_FAILED', error.message)
    throw error
  }
}

/** A ROM image, a battery save, or a BIOS dump must never ship in a package. */
function isRomOrBiosMember(path: string): boolean {
  const lower = path.toLowerCase()
  if (/\.(?:gba|gb|gbc|sgb|sav)$/.test(lower)) return true
  return lower === 'bios.bin' || lower.endsWith('/bios.bin')
}

/**
 * The in-archive runtime manifest. Retro games must declare it; any game
 * that declares one must agree with its signed contract engine, so the
 * submission manifest, the contract and the archive cannot drift apart.
 */
function assertRetroGameJson(files: TarEntries, engine: unknown): void {
  const bytes = files.get('game.json')
  if (engine !== 'retro-emulation') {
    if (!bytes) return
    const declared = parseJson(bytes, 'game.json') as Record<string, any>
    if (typeof declared.engine === 'string' && declared.engine !== engine) {
      throw moduleError('VALIDATION_FAILED', `game.json engine ${declared.engine} does not match the gameRuntime contract engine ${String(engine)}`)
    }
    return
  }
  if (!bytes) throw moduleError('VALIDATION_FAILED', 'Retro-emulation game archive lacks game.json (engine, core pin, licence, romBundled)')
  const declared = parseJson(bytes, 'game.json') as Record<string, any>
  if (declared.schema !== 'modula.gubic.game-runtime.v1' || declared.engine !== 'retro-emulation' ||
      declared.core !== 'mgba' || !/^[a-f0-9]{40}$/.test(declared.coreRevision ?? '') ||
      declared.licence !== 'MPL-2.0' || declared.romBundled !== false) {
    throw moduleError('VALIDATION_FAILED', 'game.json must declare engine retro-emulation, core mgba, a 40-hex coreRevision, licence MPL-2.0 and romBundled false')
  }
}

export function verifyOptionalArchive(bytes: Buffer, category: 'module' | 'panel' | 'theme' | 'web-runtime' | 'asset-pack'): TarEntries {
  if (bytes.length > 50 * 1024 * 1024) throw moduleError('VALIDATION_FAILED', 'Optional archive exceeds 50 MiB')
  let files: TarEntries
  try { files = readTarGz(bytes, {maxUncompressedBytes: 64 * 1024 * 1024, maxEntries: 512, strictUstar: true}) }
  catch (error) { throw moduleError('VALIDATION_FAILED', `Optional archive: ${(error as Error).message}`) }
  const inventoryBytes = files.get('package.files.json')
  if (!inventoryBytes) throw moduleError('VALIDATION_FAILED', 'Optional archive lacks a digest inventory')
  const inventory = parseJson(inventoryBytes, 'package.files.json') as Record<string, any>
  if (inventory.schema !== 'modula.package-files.1' || !inventory.files || typeof inventory.files !== 'object' || Array.isArray(inventory.files)) {
    throw moduleError('VALIDATION_FAILED', 'Optional archive inventory is invalid')
  }
  const actual = [...files.keys()].filter(path => path !== 'package.files.json').sort()
  if (JSON.stringify(actual) !== JSON.stringify(Object.keys(inventory.files).sort())) {
    throw moduleError('VALIDATION_FAILED', 'Optional archive inventory does not match its members')
  }
  for (const path of actual) {
    if (path.split('/').some(part => !part || part === '.' || part === '..') ||
        /\.(?:wasm|dylib|so|dll|exe|node|ipa|app|framework|a|o|jar|class|cs)$/i.test(path) ||
        hasNativeExecutableMagic(files.get(path)!)) {
      throw moduleError('VALIDATION_FAILED', `Optional archive contains an unsafe member: ${path}`)
    }
    if (category === 'web-runtime' && !/\.(?:js|mjs|css|json|map)$/i.test(path)) {
      throw moduleError('VALIDATION_FAILED', `Web runtime has an unsupported member: ${path}`)
    }
    if (inventory.files[path] !== sha256(files.get(path)!)) {
      throw moduleError('VALIDATION_FAILED', `Optional archive member digest mismatch: ${path}`)
    }
  }
  if (category === 'web-runtime' && JSON.stringify(actual) !== JSON.stringify(['engine.mjs'])) {
    throw moduleError('VALIDATION_FAILED', 'Web runtime must expose exactly engine.mjs')
  }
  if (category === 'panel') {
    // The module content shape, tightened for a new category with no
    // legacy packages: the declarative frontend the native host will
    // consume, plus JSON/image content only. No script, HTML, CSS or
    // SVG member can ride in unreviewed.
    if (!actual.includes(PANEL_FRONTEND_PATH)) {
      throw moduleError('VALIDATION_FAILED', `Panel archive lacks ${PANEL_FRONTEND_PATH}`)
    }
    for (const path of actual) {
      if (path !== 'LICENSE' && !/\.(?:json|png|jpe?g|webp)$/i.test(path)) {
        throw moduleError('VALIDATION_FAILED', `Panel archive has an unsupported member: ${path}`)
      }
    }
  }
  if (category === 'theme') {
    // One strict theme.json and an optional licence. Presentation
    // artwork is a separately verified release asset, never archive
    // content the theme store would have to interpret.
    if (!actual.includes('theme.json') || actual.some(path => path !== 'theme.json' && path !== 'LICENSE')) {
      throw moduleError('VALIDATION_FAILED', 'Theme archive must contain exactly theme.json and an optional LICENSE')
    }
  }
  return files
}

export const PANEL_FRONTEND_PATH = 'frontend/frontend.manifest.json'

/**
 * The reverse of the category check in assertPanelThemeDistribution:
 * a panel or theme product that declares a distribution must declare
 * its own category. Without this, a panel/theme declaring module or
 * asset-pack would get only the generic archive check, and one
 * declaring model-data no archive verification beyond the artifact
 * path extension, while the install plan took the category straight
 * from the distribution. Other kinds keep their existing categories.
 */
export function assertPanelThemeOwnCategory(product: NormalizedMpsProduct, category: unknown): void {
  if ((product.kind === 'panel' || product.kind === 'theme') && category !== product.kind) {
    throw moduleError('VALIDATION_FAILED', 'A ' + product.kind + ' product must declare its own distribution category')
  }
}

/**
 * Bind a panel/theme distribution archive to the canonical product
 * manifest (2026-12-13). Category alone never admits bytes: the
 * product kind must be the category, the package is root-only gzip
 * content with no execution provider, a panel's archive frontend must
 * be byte-identical to the declared frontend ingest will validate
 * (utility contract included), and a theme is frontend/backend/
 * permission/capability-free with a theme.json that passes the same
 * closed validator the device runs, for this exact release identity.
 * Trust, signature and revocation stay where they already were: this
 * only decides what shape of bytes may enter distribution.
 */
export function assertPanelThemeDistribution(input: {
  category: 'panel' | 'theme'
  product: NormalizedMpsProduct
  distribution: Record<string, any>
  frontendBytes: Buffer | null
  files: TarEntries
}): void {
  const {category, product, distribution, frontendBytes, files} = input
  const dependencies = distribution.dependencies ?? []
  if (product.kind !== category || distribution.artifact?.mediaType !== 'application/gzip'
      || !Array.isArray(dependencies) || dependencies.length || distribution.executionProvider) {
    throw moduleError('VALIDATION_FAILED', `${category} distribution must match the product kind and be root-only gzip content`)
  }
  if (category === 'panel') {
    const archived = files.get(PANEL_FRONTEND_PATH)
    if (product.frontendMode !== 'declarative' || !frontendBytes || !archived || !archived.equals(frontendBytes)) {
      throw moduleError('VALIDATION_FAILED', 'Panel archive frontend must be the declared declarative frontend, byte for byte')
    }
    return
  }
  const required = distribution.requiredCapabilities ?? []
  if (product.frontendMode !== 'none' || product.backendMode !== 'none' || frontendBytes
      || product.permissions.length || !Array.isArray(required) || required.length) {
    throw moduleError('VALIDATION_FAILED', 'A theme has no frontend, backend, permissions or host capabilities')
  }
  const validated = validateThemeArtifact(files.get('theme.json')!, {productId: product.productId, version: product.version})
  if (!validated.ok) {
    throw moduleError('VALIDATION_FAILED', validated.diagnostics.map(item => `${item.code}: ${item.message}`).join('; '))
  }
}

function hasNativeExecutableMagic(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 4).toString('hex')
  return head === '7f454c46' || bytes.subarray(0, 2).toString('hex') === '4d5a' ||
    ['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca'].includes(head)
}

export function releaseChannelFromMps(bytes: Buffer): GreenfieldReleaseChannel {
  const raw = parseJson(bytes, 'modula.product.json') as Record<string, any>
  return parseReleaseChannel(raw.release?.channel)
}

function safeArtifactFilename(value: string): string {
  const filename = value.replace(/^.*[/\\]/, '').replace(/[^A-Za-z0-9._-]/g, '-')
  return filename && filename !== '.' && filename !== '..' ? filename : 'module-package.tar.gz'
}

type Provenance = {
  productId: string
  version: string
  repository: string
  releaseTag: string
  releaseCommit: string
  packageFile: string
  packageChecksum: string
  productManifestChecksum: string | null
  greenfieldManifestChecksum: string | null
  standardManifestChecksum: string | null
  frontendArtifact: string | null
  frontendChecksum: string | null
  signature: unknown
}

function parseProvenance(bytes: Buffer): Provenance {
  const raw = parseJson(bytes, 'provenance') as Record<string, unknown>
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null)
  const digest = (value: unknown, label: string) => {
    const result = text(value)
    if (result !== null && !/^[0-9a-f]{64}$/.test(result)) throw moduleError('VALIDATION_FAILED', `Provenance ${label} is not a SHA-256`)
    return result
  }
  const provenance: Provenance = {
    productId: text(raw.productId) ?? text(raw.moduleId) ?? '',
    version: text(raw.version) ?? text(raw.moduleVersion) ?? '',
    repository: text(raw.repository) ?? '',
    releaseTag: text(raw.releaseTag) ?? '',
    releaseCommit: text(raw.releaseCommit) ?? '',
    packageFile: text(raw.packageFile) ?? text(raw.releaseAssetName) ?? '',
    packageChecksum: digest(raw.packageChecksum, 'packageChecksum') ?? '',
    productManifestChecksum: digest(raw.productManifestChecksum, 'productManifestChecksum'),
    greenfieldManifestChecksum: digest(raw.greenfieldManifestChecksum, 'greenfieldManifestChecksum'),
    standardManifestChecksum: digest(raw.standardManifestChecksum, 'standardManifestChecksum'),
    frontendArtifact: text(raw.frontendArtifact),
    frontendChecksum: digest(raw.frontendChecksum, 'frontendChecksum'),
    signature: raw.signature ?? null,
  }
  if (!provenance.productId || !provenance.version || !provenance.repository || !provenance.releaseTag || !provenance.packageFile || !provenance.packageChecksum) {
    throw moduleError('VALIDATION_FAILED', 'Provenance is missing product identity, repository, tag, package file or package checksum')
  }
  if (!/^[0-9a-f]{40}$/.test(provenance.releaseCommit)) throw moduleError('VALIDATION_FAILED', 'Provenance requires an exact 40-character release commit')
  if (!/^[A-Za-z0-9._-]+\.tgz$/.test(provenance.packageFile)) throw moduleError('VALIDATION_FAILED', 'Provenance package file name is invalid')
  return provenance
}

/**
 * modula.product.json is canonical; module.manifest.json and the optional
 * legacy modula.module.json are generated adapters. Any disagreement on
 * identity, version, publisher or source repository rejects the release.
 */
function assertAdapterConsistency(input: {mps: Record<string, any>; product: {productId: string; version: string}; manifest: GreenfieldModuleManifest; legacy: Record<string, any> | null; provenance: Provenance; repository: string; releaseTag: string}) {
  const {mps, product, manifest, legacy, provenance} = input
  const conflicts: string[] = []
  const expect = (label: string, actual: unknown, expected: unknown) => {
    if (actual !== expected) conflicts.push(`${label}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`)
  }
  expect('module.manifest.json moduleId', manifest.moduleId, product.productId)
  expect('module.manifest.json version', manifest.version, product.version)
  expect('provenance productId', provenance.productId, product.productId)
  expect('provenance version', provenance.version, product.version)
  const publisherId = typeof mps.publisher?.id === 'string' ? mps.publisher.id : null
  if (publisherId) expect('module.manifest.json publisher', manifest.publisher.publisherId, publisherId)
  const mpsRepository = typeof mps.source?.repository === 'string' ? mps.source.repository : null
  if (mpsRepository) expect('module.manifest.json source.repository', manifest.source.repository, mpsRepository)
  if (manifest.source.repository.toLowerCase() !== input.repository.toLowerCase()) conflicts.push(`module.manifest.json source.repository ${manifest.source.repository} != ${input.repository}`)
  if (manifest.source.releaseTag && manifest.source.releaseTag !== input.releaseTag) conflicts.push(`module.manifest.json source.releaseTag ${manifest.source.releaseTag} != ${input.releaseTag}`)
  if (manifest.source.releaseAssetName && manifest.source.releaseAssetName !== provenance.packageFile) conflicts.push(`module.manifest.json source.releaseAssetName ${manifest.source.releaseAssetName} != ${provenance.packageFile}`)
  if (legacy) {
    expect('modula.module.json id', legacy.id ?? legacy.moduleId, product.productId)
    expect('modula.module.json version', legacy.moduleVersion ?? legacy.version, product.version)
    const legacyPublisher = legacy.publisher?.id ?? legacy.publisher?.publisherId
    if (publisherId && legacyPublisher !== undefined) expect('modula.module.json publisher', legacyPublisher, publisherId)
  }
  if (mps.gameRuntime?.type === 'web-mini-game') {
    const expected = webGamePermissionsFromMps(mps)
    const normalize = (items: GreenfieldModulePermission[]) => items.map(item => ({permission: item.permission, reason: item.reason, risk: item.risk ?? null}))
      .sort((a, b) => a.permission.localeCompare(b.permission))
    if (JSON.stringify(normalize(manifest.permissions)) !== JSON.stringify(normalize(expected))) {
      conflicts.push('module.manifest.json permissions do not match the scoped MPS requests')
    }
  }
  if (conflicts.length) throw moduleError('VALIDATION_FAILED', `Release adapters conflict with modula.product.json: ${conflicts.join('; ')}`)
}

/** Expand generic MPS record requests to the registry's exact collection grants. */
export function webGamePermissionsFromMps(mps: Record<string, any>): GreenfieldModulePermission[] {
  const moduleId = mps.identity?.id
  if (typeof moduleId !== 'string' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(moduleId)) {
    throw moduleError('VALIDATION_FAILED', 'Web game module identity is invalid for scoped grants')
  }
  const records = mps.backend?.records ?? []
  if (!Array.isArray(records)) throw moduleError('VALIDATION_FAILED', 'Web game record declarations are invalid')
  const recordIds = records.map((item: any) => item?.id)
  if (recordIds.some((id: unknown) => typeof id !== 'string' || !/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(id))
    || new Set(recordIds).size !== recordIds.length) {
    throw moduleError('VALIDATION_FAILED', 'Web game record IDs are invalid or duplicated')
  }
  const requests = mps.permissions ?? []
  if (!Array.isArray(requests)) throw moduleError('VALIDATION_FAILED', 'Web game permissions are invalid')
  const grants: GreenfieldModulePermission[] = []
  for (const item of requests) {
    const id = item?.id
    const reason = item?.reason
    const risk = item?.risk
    if (typeof id !== 'string' || typeof reason !== 'string' || !reason.trim()
      || !['low', 'medium', 'high', 'restricted'].includes(risk)) {
      throw moduleError('VALIDATION_FAILED', 'Web game permission declaration is incomplete')
    }
    const expanded = id === 'records:read' || id === 'records:write'
      ? recordIds.map((recordId: string) => `records:module.${moduleId}.${recordId}:${id.slice('records:'.length)}`)
      : [id]
    for (const permission of expanded) {
      if (!isSupportedModulePermission(permission)) throw moduleError('VALIDATION_FAILED', `Unsupported web game permission ${permission}`)
      grants.push({permission, reason, risk})
    }
  }
  if (new Set(grants.map(item => item.permission)).size !== grants.length) {
    throw moduleError('VALIDATION_FAILED', 'Web game permissions contain duplicate scoped grants')
  }
  return grants.sort((a, b) => a.permission.localeCompare(b.permission))
}

function assertStoredProvenance(verified: VerifiedGithubRelease, release: GreenfieldModuleReleaseRecord) {
  if (release.sourceRepository.toLowerCase() !== verified.manifest.source.repository.toLowerCase()
    || release.sourceCommit !== verified.releaseCommit
    || release.manifestSha256 !== verified.evidence.manifestSha256
    || release.releaseSha256 !== verified.packageSha256) {
    throw moduleError('CONFLICT', `Stored release ${verified.productId}@${verified.version} does not match the GitHub release; immutable releases are never overwritten`)
  }
}

function assertAssetDigest(asset: GithubReleaseAsset, bytes: Buffer) {
  if (asset.digest && asset.digest !== `sha256:${sha256(bytes)}`) throw moduleError('VALIDATION_FAILED', `GitHub digest mismatch for ${asset.name}`)
}

export function normalizeRepository(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(value.trim())) throw moduleError('VALIDATION_FAILED', 'repository must be owner/name')
  return value.trim()
}

export function normalizeTag(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/.test(value.trim()) || value.includes('..')) throw moduleError('VALIDATION_FAILED', 'releaseTag is invalid')
  return value.trim()
}

function parseJson(bytes: Buffer, label: string): unknown {
  try { return JSON.parse(bytes.toString('utf8')) } catch { throw moduleError('VALIDATION_FAILED', `${label} is not valid JSON`) }
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}
