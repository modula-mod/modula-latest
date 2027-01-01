import {
  extractModuleStandard20Summary,
  compareSemver,
  monetisationModeOf,
  runtimeSupportDiagnosticsForManifest,
  runtimeSupportForStandardVersion,
  type GreenfieldModuleManifest,
  type GreenfieldModuleMonetisation,
} from '@modula/greenfield-module-manifest'
import {GREENFIELD_REGISTRY_PRODUCT_KINDS, type GreenfieldRegistryFilter, type GreenfieldRegistryModuleSummary, type GreenfieldRegistryMonetisation, type GreenfieldRegistryStandardMetadata} from '@modula/greenfield-module-registry-contracts'
import type {ModulaDb} from '../database/client.js'
import {moduleError} from './module-errors.js'
import type {GreenfieldModuleReleaseRecord} from './module-domain.js'
import {normalizeModuleManifest} from './manifest-normalizer.js'
import {GreenfieldModuleReleaseService} from './release-service.js'
import {classifyBetaModule, installabilityForBetaModule} from './beta-catalogue-policy.js'
import {moduleIdFamily, resolveCanonicalModuleId} from '@modula/greenfield-contracts'
import {GreenfieldModuleMarketplaceService, notesList} from './marketplace-service.js'
import {GreenfieldRegistryPresentationService} from './registry-presentation-service.js'
import {GreenfieldRegistryTrustService, productProjection, type RegistryTrustOptions} from './registry-trust-service.js'
import {GreenfieldModuleDependencyResolver} from './dependency-resolver.js'
import {catalogueLimit, cataloguePage, compareText, decodeCatalogueCursor, isPublicRelease, publicReleaseRank, selectPublicRelease} from './catalogue-truth.js'
import {delistedCatalogueIds, isCatalogueDelisted, isDelistedCatalogueId} from './catalogue-delisting.js'

export type RegistryListLog = {
  warn(fields: Record<string, unknown>, message: string): void
}

export type GreenfieldModuleRegistryOptions = {publicApiUrl?: string | null; log?: RegistryListLog}

export class GreenfieldModuleRegistryService {
  private readonly releases: GreenfieldModuleReleaseService
  private readonly marketplace: GreenfieldModuleMarketplaceService
  readonly presentation: GreenfieldRegistryPresentationService
  readonly trust: GreenfieldRegistryTrustService

  constructor(private readonly db: ModulaDb, private readonly options: GreenfieldModuleRegistryOptions = {}) {
    this.releases = new GreenfieldModuleReleaseService(db)
    this.marketplace = new GreenfieldModuleMarketplaceService(db)
    this.presentation = new GreenfieldRegistryPresentationService(db, options.publicApiUrl)
    this.trust = new GreenfieldRegistryTrustService(db)
  }

  async listModules(filters: GreenfieldRegistryFilter = {}): Promise<{items: GreenfieldRegistryModuleSummary[]; nextCursor: string | null}> {
    const limit = catalogueLimit(filters.limit)
    if (filters.productKind !== undefined && filters.productKind !== 'all'
      && !(GREENFIELD_REGISTRY_PRODUCT_KINDS as readonly string[]).includes(filters.productKind)) {
      throw moduleError('VALIDATION_FAILED', `productKind must be one of ${GREENFIELD_REGISTRY_PRODUCT_KINDS.join(', ')}, all`)
    }
    const cursor = decodeCatalogueCursor(filters.cursor, 'registry')
    // Delisting is read once per listing and applied to both halves of
    // the catalogue: a delisted published product must not list through
    // its releases, and a delisted placeholder must not list at all.
    // Gubic and the Product Hub build on this listing, so they inherit it.
    const delisted = await delistedCatalogueIds(this.db)
    const releases = await this.db
      .selectFrom('greenfield_module_releases')
      .innerJoin('greenfield_module_versions', 'greenfield_module_versions.module_version_id', 'greenfield_module_releases.module_version_id')
      .innerJoin('greenfield_publishers', 'greenfield_publishers.publisher_id', 'greenfield_module_releases.publisher_id')
      .leftJoin('greenfield_mps_ingestions', 'greenfield_mps_ingestions.release_id', 'greenfield_module_releases.release_id')
      .select([
        'greenfield_module_releases.release_id',
        'greenfield_module_releases.module_id',
        'greenfield_module_releases.version',
        'greenfield_module_releases.release_state',
        'greenfield_module_releases.release_channel',
        'greenfield_module_releases.release_sha256',
        'greenfield_module_releases.license_status',
        'greenfield_module_releases.trust_level',
        'greenfield_module_releases.published_at',
        'greenfield_module_releases.product_kind',
        'greenfield_module_releases.monetisation_mode',
        'greenfield_module_releases.monetisation_json',
        'greenfield_mps_ingestions.registry_kind as mps_kind',
        'greenfield_module_versions.manifest',
        'greenfield_publishers.publisher_id',
        'greenfield_publishers.display_name',
      ])
      .$if(Boolean(filters.publisher), qb => qb.where('greenfield_module_releases.publisher_id', '=', filters.publisher!))
      .$if(Boolean(filters.trust), qb => qb.where('greenfield_module_releases.trust_level', '=', filters.trust as any))
      .$if(Boolean(filters.status), qb => qb.where('greenfield_module_releases.release_state', '=', filters.status as any))
      .orderBy('greenfield_module_releases.module_id')
      .orderBy('greenfield_module_releases.version', 'desc')
      .execute()

    const byModule = new Map<string, GreenfieldRegistryModuleSummary>()
    const latestReleaseIds = new Map<string, string>()
    const latestReleaseDigests = new Map<string, string | null>()
    for (const row of releases as any[]) {
      // Public truth only, before the manifest is read at all: the beta
      // policy alone marks any quarantined row visible, so a quarantined
      // release that never published used to get a public card carrying its
      // name, description, permissions and monetisation. A once-published
      // quarantined release stays listed; unpublished work never does.
      // Planned products are extension-catalogue placeholders below, not
      // release rows.
      if (!isPublicRelease({releaseState: row.release_state, publishedAt: row.published_at})) continue
      if (isCatalogueDelisted(delisted, row.module_id)) continue
      const manifest = row.manifest as GreenfieldModuleManifest
      const canonicalId = resolveCanonicalModuleId(row.module_id)
      // MPS is canonical for product identity. The extension-product kind in
      // the signed adapter remains "module" for a game hosted by that module.
      const productKind = row.mps_kind ?? row.product_kind
      const compatibility = manifest?.compatibility
      if (compatibility == null || typeof compatibility !== 'object') {
        // Incomplete published fixtures (and similarly broken releases) must not
        // 500 the whole listing. Skip the row, matching the existing `continue`
        // path for entries the catalogue cannot show.
        this.options.log?.warn({
          moduleId: canonicalId,
          releaseId: row.release_id,
          version: row.version,
          reason: 'missing_manifest_compatibility',
        }, 'skipping registry listing entry with no manifest.compatibility')
        continue
      }
      if ((filters.productKind ?? 'module') !== 'all' && productKind !== (filters.productKind ?? 'module')) continue
      if (filters.q && !`${manifest.name} ${manifest.description} ${canonicalId}`.toLowerCase().includes(filters.q.toLowerCase())) continue
      const platforms = Array.isArray(compatibility.platforms) ? compatibility.platforms : []
      if (filters.platform && !platforms.includes(filters.platform)) continue
      const beta = classifyBetaModule({moduleId: canonicalId, status: row.release_state, manifest: manifest as any})
      if (!beta.visibleInBeta) continue
      const existing = byModule.get(canonicalId)
      // Same rank as the detail page (catalogue-truth.ts): a published
      // release on any channel represents the product before quarantined
      // or other history, stable first within a state, version last — so
      // card and detail can never name different releases.
      const rank = publicReleaseRank({releaseState: row.release_state, releaseChannel: row.release_channel})
      const existingRank = existing ? publicReleaseRank({releaseState: existing.status, releaseChannel: existing.releaseChannel}) : null
      const newer = !existing || rank < existingRank!
        || (rank === existingRank && versionIsNewer(row.version, existing.latestVersion))
      if (newer) {
        const installable = row.release_state === 'published'
        latestReleaseIds.set(canonicalId, row.release_id)
        latestReleaseDigests.set(canonicalId, row.release_sha256 ?? null)
        byModule.set(canonicalId, {
          moduleId: canonicalId,
          productKind,
          name: manifest.name,
          description: manifest.description,
          publisherId: row.publisher_id,
          publisherName: row.display_name,
          latestVersion: row.version,
          registryReleaseId: row.release_id,
          releaseChannel: row.release_channel,
          trustLevel: row.trust_level,
          licenseStatus: row.license_status,
          status: row.release_state,
          installable,
          platforms,
          permissionRequirements: manifest.permissions,
          monetisation: monetisationForListing(row, manifest),
          compatibility: compatibility as unknown as Record<string, unknown>,
          standard: standardMetadataForManifest(manifest),
          betaClassification: beta.classification,
          installability: installabilityForBetaModule({
            moduleId: canonicalId,
            version: row.version,
            releaseState: row.release_state,
            classification: beta.classification,
            installable,
          }),
        } as any)
      }
    }

    const placeholders = await this.db
      .selectFrom('greenfield_extension_catalogue')
      .selectAll()
      .$if((filters.productKind ?? 'module') !== 'all', qb => qb.where('kind', '=', filters.productKind ?? 'module'))
      .execute()
    for (const row of placeholders) {
      if (isCatalogueDelisted(delisted, row.slug) || delisted.has(row.extension_id)) continue
      const manifest = (row.manifest ?? {}) as any
      const moduleId = resolveCanonicalModuleId(manifest.moduleId ?? row.slug)
      const status = (manifest.state === 'planned' ? 'planned' : row.catalogue_status) as GreenfieldRegistryModuleSummary['status']
      const beta = classifyBetaModule({moduleId, status, manifest})
      if (!beta.visibleInBeta) continue
      if (byModule.has(moduleId)) continue
      if (filters.q && !`${row.name} ${row.description} ${moduleId}`.toLowerCase().includes(filters.q.toLowerCase())) continue
      if (filters.status && filters.status !== row.catalogue_status && filters.status !== manifest.state) continue
      byModule.set(moduleId, {
        moduleId,
        productKind: row.kind as any,
        name: row.name,
        description: row.description,
        publisherId: 'modula',
        publisherName: row.publisher,
        latestVersion: null,
        registryReleaseId: null,
        releaseChannel: null,
        releaseSizeBytes: null,
        trustLevel: row.trust,
        licenseStatus: manifest.inactive ? 'unknown' : 'firstParty',
        status,
        installable: false,
        platforms: [],
        monetisation: {mode: 'free'},
        standard: standardMetadataForManifest(manifest),
        betaClassification: beta.classification,
        installability: installabilityForBetaModule({
          moduleId,
          version: null,
          releaseState: status,
          classification: beta.classification,
          installable: false,
        }),
      } as any)
    }

    // Real keyset pagination over the canonical id (the list's sort key).
    // The old nextCursor was String(limit) and no code consumed a cursor,
    // so everything past the first page was silently unreachable.
    const page = cataloguePage(Array.from(byModule.values()).sort((a, b) => compareText(a.moduleId, b.moduleId)), {
      scope: 'registry',
      limit,
      cursor,
      cursorFor: item => ({key: item.moduleId, id: item.moduleId}),
      compareToCursor: (item, after) => compareText(item.moduleId, after.id),
    })
    const items = page.items
    const presentations = await this.presentation.forReleases(items.map(item => latestReleaseIds.get(item.moduleId) ?? ''))
    const digests = [...new Set(items.map(item => latestReleaseDigests.get(item.moduleId)).filter((value): value is string => Boolean(value)))]
    const blobSizes = digests.length
      ? await this.db.selectFrom('greenfield_release_asset_blobs').select(['sha256', 'byte_size']).where('sha256', 'in', digests).execute()
      : []
    const sizeByDigest = new Map(blobSizes.map(row => [row.sha256, Number(row.byte_size)]))
    for (const item of items as any[]) {
      const releaseId = latestReleaseIds.get(item.moduleId)
      item.registryReleaseId = releaseId ?? null
      item.releaseSizeBytes = sizeByDigest.get(latestReleaseDigests.get(item.moduleId) ?? '') ?? null
      item.presentation = releaseId ? summaryPresentation(presentations.get(releaseId) ?? null) : null
    }
    await Promise.all((items as any[]).map(async item => {
      const releaseId = latestReleaseIds.get(item.moduleId)
      const release = releaseId ? await this.releases.getReleaseById(releaseId) : undefined
      const trust = release ? await this.trust.forRelease(release, {}, item.latestVersion ?? null) : null
      item.trustSummary = trust ? summaryTrust(trust) : null
      if (trust) {
        item.installable = trust.verified
        item.installability = installabilityForBetaModule({
          moduleId: item.moduleId,
          version: item.latestVersion,
          releaseId,
          releaseState: item.status,
          classification: item.betaClassification,
          installable: trust.verified,
        })
      }
    }))
    return {items, nextCursor: page.nextCursor}
  }

  async getModule(moduleId: string, trustOptions: RegistryTrustOptions = {}) {
    const canonicalId = resolveCanonicalModuleId(moduleId)
    // A delisted product is indistinguishable from a missing one on
    // public reads, whether it has releases or is only a placeholder.
    if (await isDelistedCatalogueId(this.db, canonicalId)) {
      throw moduleError('NOT_FOUND', `Module ${moduleId} not found`)
    }
    // Unpublished work neither shows nor shadows: a pendingReview — or
    // never-published quarantined — stable release must not 404 a product
    // whose published beta is live, and its manifest must never be the one
    // this public detail serves. A once-published quarantined release
    // stays, matching the listing's visible QUARANTINED card.
    const releases = (await this.listVersions(canonicalId))
      .filter(item => isPublicRelease(item))
    if (releases.length > 0) {
      const newestPublished = releases.find(item => item.releaseState === 'published') ?? null
      // Published on any channel before public history (listVersions is
      // newest-version-first, which selectPublicRelease relies on).
      const latest = selectPublicRelease(releases)!
      const latestPublishedVersion = releases.find(item => item.releaseState === 'published' && item.releaseChannel === 'stable')?.version ?? null
      const beta = classifyBetaModule({moduleId: latest.moduleId, status: latest.releaseState, manifest: latest.manifest as any})
      if (!beta.visibleInBeta) throw moduleError('NOT_FOUND', `Module ${moduleId} not found`)
      const manifestRecord = latest.manifest as Record<string, unknown>
      const [product, packageSizeBytes, mpsIdentity] = await Promise.all([
        this.productProjectionFor(latest.releaseId),
        this.packageSizeBytes(latest.releaseSha256),
        this.db.selectFrom('greenfield_mps_ingestions').select('registry_kind')
          .where('release_id', '=', latest.releaseId).executeTakeFirst(),
      ])
      const [marketplace, presentation, trust] = await Promise.all([
        this.marketplace.project({
          moduleId: latest.moduleId,
          manifest: latest.manifest,
          registryPublishedAt: latest.publishedAt ? new Date(latest.publishedAt as any) : null,
          registryRelease: {sizeBytes: packageSizeBytes, notes: notesList(product?.release?.notes)},
        }),
        this.presentation.forRelease(latest.releaseId),
        this.trust.forRelease(latest, trustOptions, latestPublishedVersion),
      ])
      return {
        registryReleaseId: latest.releaseId,
        product,
        presentation,
        registryTrust: trust,
        moduleId: latest.moduleId,
        productKind: mpsIdentity?.registry_kind ?? (latest.manifest as any).extensionProduct?.kind ?? 'module',
        name: latest.manifest.name,
        description: latest.manifest.description,
        publisher: latest.manifest.publisher,
        latestVersion: latest.version,
        latestStableVersion: latest.releaseChannel === 'stable' ? latest.version : null,
        newestPublishedVersion: newestPublished?.version ?? null,
        newestPublishedChannel: newestPublished?.releaseChannel ?? null,
        releaseChannel: latest.releaseChannel,
        status: latest.releaseState,
        trust: latest.trustLevel,
        license: latest.licenseStatus,
        compatibility: latest.manifest.compatibility,
        contributions: latest.manifest.contributions,
        permissions: latest.manifest.permissions,
        backend: latest.manifest.backend,
        ai: latest.manifest.ai,
        monetisation: monetisationFromManifest(latest.manifest),
        manifest: latest.manifest,
        manifestSha256: latest.manifestSha256,
        releaseSha256: latest.releaseSha256,
        source: {
          repository: latest.sourceRepository,
          commit: latest.sourceCommit,
          manifestPath: latest.manifestPath,
        },
        standardMetadata: standardMetadataForManifest(latest.manifest),
        normalizedManifest: normalizeModuleManifest(latest.manifest, {
          manifestSha256: latest.manifestSha256,
          releaseSha256: latest.releaseSha256,
        }),
        marketplace,
        releaseNotes: marketplace.release.notes,
        publishedAt: marketplace.release.publishedAt,
        releaseSizeBytes: marketplace.release.sizeBytes,
        betaClassification: beta.classification,
        installability: installabilityForBetaModule({
          moduleId: latest.moduleId,
          version: latest.version,
          releaseId: latest.releaseId,
          releaseState: latest.releaseState,
          classification: beta.classification,
          installable: trust.verified,
        }),
        dependencyGraph: manifestRecord.dependencyGraph,
        // DESIGN §3.2 (module dependencies): declared product dependencies
        // of the latest published release, resolved against the published
        // registry (no account state; account-relative states come from
        // GET /v1/modules/:moduleId/dependency-resolution).
        dependencies: newestPublished
          ? (await new GreenfieldModuleDependencyResolver(this.db).resolve({moduleId: newestPublished.moduleId, manifest: newestPublished.manifest})).dependencies
              .filter(dependency => (dependency.relation === 'requires' || dependency.relation === 'optional') && !dependency.provides && dependency.moduleId !== 'unknown')
              .map(dependency => ({
                moduleId: dependency.resolvedModuleId ?? dependency.moduleId,
                versionRange: dependency.requestedRange,
                optional: dependency.optional,
                resolvedVersion: dependency.resolvedVersion,
              }))
          : [],
        serviceRegistry: manifestRecord.serviceRegistry,
        apiRegistry: manifestRecord.apiRegistry,
        eventBus: manifestRecord.eventBus,
        hookRegistry: manifestRecord.hookRegistry,
        capabilityDiscovery: manifestRecord.capabilityDiscovery,
      }
    }
    const placeholder = await this.db
      .selectFrom('greenfield_extension_catalogue')
      .selectAll()
      .where('slug', 'in', [...moduleIdFamily(canonicalId)])
      .executeTakeFirst()
    if (!placeholder) throw moduleError('NOT_FOUND', `Module ${moduleId} not found`)
    const manifest = (placeholder.manifest ?? {}) as Record<string, unknown>
    const status = (manifest.state === 'planned' ? 'planned' : placeholder.catalogue_status) as GreenfieldRegistryModuleSummary['status']
    const beta = classifyBetaModule({moduleId, status, manifest})
    if (!beta.visibleInBeta) throw moduleError('NOT_FOUND', `Module ${moduleId} not found`)
    return {
      moduleId: canonicalId,
      // Slug is unique, so the placeholder that listed is the one that
      // opens — a non-module placeholder used to list and then 404 on tap.
      productKind: placeholder.kind,
      name: placeholder.name,
      description: placeholder.description,
      publisher: {publisherId: 'modula', displayName: placeholder.publisher},
      latestVersion: null,
      status,
      trust: placeholder.trust,
      license: 'unknown',
      compatibility: {},
      contributions: {},
      dependencies: [],
      placeholder: manifest,
      standardMetadata: standardMetadataForManifest(manifest),
      betaClassification: beta.classification,
      installability: installabilityForBetaModule({
        moduleId,
        version: null,
        releaseState: status,
        classification: beta.classification,
        installable: false,
      }),
    }
  }

  async listVersions(moduleId: string): Promise<GreenfieldModuleReleaseRecord[]> {
    const canonicalId = resolveCanonicalModuleId(moduleId)
    const preflight = classifyBetaModule({moduleId: canonicalId, status: 'published'})
    if (!preflight.visibleInBeta) throw moduleError('NOT_FOUND', `Module ${canonicalId} not found`)
    const rows = await this.db
      .selectFrom('greenfield_module_releases')
      .innerJoin('greenfield_module_versions', 'greenfield_module_versions.module_version_id', 'greenfield_module_releases.module_version_id')
      .select([
        'greenfield_module_releases.release_id',
        'greenfield_module_releases.extension_id',
        'greenfield_module_releases.extension_version_id',
        'greenfield_module_releases.module_id',
        'greenfield_module_releases.version',
        'greenfield_module_releases.publisher_id',
        'greenfield_module_releases.release_state',
        'greenfield_module_releases.release_channel',
        'greenfield_module_releases.manifest_sha256',
        'greenfield_module_releases.release_sha256',
        'greenfield_module_releases.signature_key_id',
        'greenfield_module_releases.signature',
        'greenfield_module_releases.source_repository',
        'greenfield_module_releases.source_commit',
        'greenfield_module_releases.manifest_path',
        'greenfield_module_releases.license_status',
        'greenfield_module_releases.trust_level',
        'greenfield_module_releases.published_at',
        'greenfield_module_versions.manifest',
      ])
      .where('greenfield_module_releases.module_id', 'in', [...moduleIdFamily(canonicalId)])
      .orderBy('greenfield_module_releases.version', 'desc')
      .execute()
    // Order by semantic version, not by string ("1.10.0" must sort above "1.9.0").
    const ordered = [...(rows as any[])].sort((left, right) => (versionIsNewer(left.version, right.version) ? -1 : versionIsNewer(right.version, left.version) ? 1 : 0))
    return ordered.map(row => ({
      releaseId: row.release_id,
      extensionId: row.extension_id,
      extensionVersionId: row.extension_version_id,
      moduleId: resolveCanonicalModuleId(row.module_id),
      version: row.version,
      publisherId: row.publisher_id,
      releaseState: row.release_state,
      releaseChannel: row.release_channel,
      manifest: row.manifest,
      manifestSha256: row.manifest_sha256,
      releaseSha256: row.release_sha256,
      signatureKeyId: row.signature_key_id,
      signature: row.signature,
      sourceRepository: row.source_repository,
      sourceCommit: row.source_commit,
      manifestPath: row.manifest_path,
      licenseStatus: row.license_status,
      trustLevel: row.trust_level,
      publishedAt: row.published_at ?? null,
    }))
  }

  async getVersion(moduleId: string, version: string): Promise<GreenfieldModuleReleaseRecord> {
    const release = await this.releases.getRelease(moduleId, version)
    if (!release) throw moduleError('NOT_FOUND', `Module release ${moduleId}@${version} not found`)
    return release
  }

  async getVersionDetail(moduleId: string, version: string, trustOptions: RegistryTrustOptions = {}) {
    const release = await this.getVersion(moduleId, version)
    const latestPublishedVersion = (await this.listVersions(release.moduleId)).find(item => item.releaseState === 'published')?.version ?? null
    const [presentation, trust, product] = await Promise.all([
      this.presentation.forRelease(release.releaseId),
      this.trust.forRelease(release, trustOptions, latestPublishedVersion),
      this.productProjectionFor(release.releaseId),
    ])
    return {...release, registryReleaseId: release.releaseId, product, presentation, registryTrust: trust}
  }

  /** Public versions: published release history only (see catalogue-truth.ts). */
  async listPublicVersions(moduleId: string): Promise<GreenfieldModuleReleaseRecord[]> {
    if (await isDelistedCatalogueId(this.db, moduleId)) return []
    return (await this.listVersions(moduleId)).filter(item => isPublicRelease(item))
  }

  /** Public version detail. An unpublished version is indistinguishable from a missing one. */
  async getPublicVersionDetail(moduleId: string, version: string, trustOptions: RegistryTrustOptions = {}) {
    if (await isDelistedCatalogueId(this.db, moduleId)) {
      throw moduleError('NOT_FOUND', `Module release ${moduleId}@${version} not found`)
    }
    const release = await this.getVersion(moduleId, version)
    if (!isPublicRelease(release)) {
      throw moduleError('NOT_FOUND', `Module release ${moduleId}@${version} not found`)
    }
    return this.getVersionDetail(moduleId, version, trustOptions)
  }

  /** Byte size of the verified release package the registry stored, when it stored it. */
  async packageSizeBytes(releaseSha256: string | null | undefined): Promise<number | null> {
    if (!releaseSha256) return null
    const row = await this.db.selectFrom('greenfield_release_asset_blobs').select('byte_size').where('sha256', '=', releaseSha256).executeTakeFirst()
    const size = row ? Number(row.byte_size) : Number.NaN
    return Number.isSafeInteger(size) && size >= 0 ? size : null
  }

  async productProjectionFor(releaseId: string) {
    const ingestion = await this.db.selectFrom('greenfield_mps_ingestions')
      .select(['manifest', 'manifest_sha256', 'product_standard'])
      .where('release_id', '=', releaseId)
      .executeTakeFirst()
    return productProjection(ingestion)
  }

  async latestPublished(moduleId: string): Promise<GreenfieldModuleReleaseRecord> {
    const releases = await this.listVersions(moduleId)
    const published = releases.filter(item => item.releaseState === 'published')
    const release = published.sort((left, right) => (versionIsNewer(left.version, right.version) ? -1 : 1))[0]
    if (!release) throw moduleError('NOT_FOUND', `Published release for ${moduleId} not found`)
    return release
  }
}

function summaryPresentation(presentation: Awaited<ReturnType<GreenfieldRegistryPresentationService['forRelease']>>) {
  if (!presentation) return null
  return {
    releaseId: presentation.releaseId,
    version: presentation.version,
    icon: presentation.icon,
    cover: presentation.cover,
    screenshots: presentation.screenshots,
    developmentAssets: presentation.developmentAssets,
  }
}

/** Compact trust summary for list items; the full block stays on the detail endpoint. */
function summaryTrust(trust: Awaited<ReturnType<GreenfieldRegistryTrustService['forRelease']>>) {
  return {
    registryReleaseId: trust.registryReleaseId,
    version: trust.version,
    releaseState: trust.releaseState,
    verified: trust.verified,
    publisherVerified: trust.publisher.verified,
    trustLevel: trust.publisher.trustLevel,
    signatureState: trust.signature.state,
    releaseSha256: trust.digests.releaseSha256,
    revoked: trust.revocation.revoked,
    quarantined: trust.quarantine.quarantined,
    warnings: trust.warnings.map(warning => warning.code),
  }
}

function versionIsNewer(candidate: string, current: string | null | undefined): boolean {
  if (!current) return true
  try {
    return compareSemver(candidate, current) > 0
  } catch {
    return false
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Declared monetisation for a listing item (M1): the stored product-record
 * columns are authoritative; the stored manifest is the fallback for rows
 * written before migration 145 (or by a path that did not set the columns).
 * Always returns a block — `free` when the product declares nothing.
 */
function monetisationForListing(
  row: {monetisation_mode?: unknown; monetisation_json?: unknown},
  manifest: GreenfieldModuleManifest | Record<string, unknown>,
): GreenfieldRegistryMonetisation {
  const stored = isRecord(row.monetisation_json) ? (row.monetisation_json as GreenfieldModuleMonetisation) : null
  const fromManifest = isRecord(manifest) ? ((manifest as {monetisation?: GreenfieldModuleMonetisation}).monetisation ?? null) : null
  const declared = stored ?? fromManifest
  if (!declared) return {mode: 'free'}
  return {
    mode: monetisationModeOf(declared),
    ...(declared.ads ? {ads: declared.ads} : {}),
    ...(declared.premium ? {premium: declared.premium} : {}),
  }
}

/** Declared monetisation from a stored manifest (detail endpoint, M1). */
function monetisationFromManifest(manifest: GreenfieldModuleManifest | Record<string, unknown>): GreenfieldRegistryMonetisation {
  const declared = isRecord(manifest) ? ((manifest as {monetisation?: GreenfieldModuleMonetisation}).monetisation ?? null) : null
  if (!declared) return {mode: 'free'}
  return {
    mode: monetisationModeOf(declared),
    ...(declared.ads ? {ads: declared.ads} : {}),
    ...(declared.premium ? {premium: declared.premium} : {}),
  }
}

function standardMetadataForManifest(input: unknown): GreenfieldRegistryStandardMetadata {
  const manifest = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}
  const summary = extractModuleStandard20Summary(manifest)
  const runtimeSupport = runtimeSupportForStandardVersion(summary.standardVersion)
  const runtimeDiagnostics = runtimeSupportDiagnosticsForManifest(manifest)
    .filter(diagnostic => diagnostic.declared && !diagnostic.operational)
  return {
    manifestVersion: typeof manifest.manifestVersion === 'number' ? manifest.manifestVersion : null,
    standardVersion: typeof manifest.standardVersion === 'string' ? manifest.standardVersion : null,
    sectionVersions: Object.fromEntries(Object.entries(summary.sectionVersions).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    runtimeSupport: runtimeSupport ? {
      standardVersion: runtimeSupport.standardVersion,
      maximumServiceInvocationDepth: runtimeSupport.maximumServiceInvocationDepth,
      sections: runtimeSupport.sections,
    } : undefined,
    runtimeDiagnostics,
    dependencies: summary.dependencies,
    registries: {
      services: summary.services,
      apis: summary.apis,
      hooks: summary.hooks,
      jobs: summary.jobs,
      storage: summary.storage,
      widgets: summary.widgets,
      navigation: summary.navigation,
      ui: summary.ui,
      automation: summary.automation,
      metrics: summary.metrics,
    },
    capabilityFlags: summary.capabilityFlags,
    capabilities: Array.isArray(manifest.capabilities)
      ? manifest.capabilities.map(capability => {
          if (typeof capability === 'string') return capability
          if (capability && typeof capability === 'object' && typeof (capability as Record<string, unknown>).id === 'string') return (capability as Record<string, string>).id
          return null
        }).filter((capability): capability is string => Boolean(capability))
      : [],
    engines: summary.engines,
  }
}
