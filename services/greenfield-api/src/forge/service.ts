/**
 * Forge service: drafts, deterministic codegen, validation, the review gate,
 * and signed publish through the existing publisher path.
 *
 * The review gate (Founder Alpha, decided by the build task): the reviewer
 * is any account whose primary_handle is in MODULA_ADMIN_HANDLES
 * (GreenfieldModulePublisherService.requireAdminAccount) — in Founder Alpha
 * that is Andrei only. The mechanism already supports a wider admin set the
 * moment another handle is named.
 *
 * Publish reuses the registry's own release service exactly the way the
 * publisher release-job processor does: the service is constructed with a
 * null governance authority, so importPendingReview -> verifyRelease ->
 * publishRelease runs the same code the console's publish path runs.
 * The admin registryAuthority.publishRelease route is the separate-gates
 * path for operator-driven publishes, not the Forge path. Forge's control
 * is its own gate (approval bound to the exact package hash) plus the
 * signature verification below, which runs before import, is repeated by
 * import itself, and is repeated a third time from registry facts by
 * verifyReleaseSignatures.
 *
 * The server never signs. Publish requires an externally-made Ed25519
 * signature over the modula.publisher-release.v1 statement, verified
 * against a registered ACTIVE key.
 */
import {createHash, randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {
  buildPublisherReleaseStatement,
  GreenfieldPublisherSigningKeyService,
  normalizeSignatureInput,
} from '../modules/release-signing.js'
import {GreenfieldModuleManifestService} from '../modules/manifest-service.js'
import {GreenfieldModulePublisherService} from '../modules/publisher-service.js'
import {GreenfieldModuleReleaseService} from '../modules/release-service.js'
import {GreenfieldMpsIngestService} from '../product-standard/ingest-service.js'
import {moduleError} from '../modules/module-errors.js'
import {GreenfieldModuleDependencyResolver} from '../modules/dependency-resolver.js'
import {
  collectOpeningAssets,
  OPENING_IMAGE_EXTENSIONS,
  OPENING_MAX_IMAGE_BYTES,
  OPENING_MAX_TOTAL_MEDIA_BYTES,
  OPENING_MAX_VIDEO_BYTES,
  usesReservedNamespace,
} from '@modula/greenfield-module-manifest'
import type {ModulaDb} from '../database/client.js'
import type {AppConfig} from '../config/index.js'
import {
  FORGE_TEMPLATE_PIN,
  ForgeCodegenError,
  generateForgeModule,
  monetisationAgreementFailures,
  packageBytesForStoredManifest,
  parseForgeDraftInput,
  resolveForgeOpeningAssets,
  sha256Hex,
  validateGeneratedModule,
  type ForgeDraftInput,
  type ForgeGeneratedModule,
  type ForgeStoredOpeningAsset,
} from './codegen.js'
import {EffectsService} from '../domains/effects/service.js'
import {validateEffectDefinition} from '../domains/effects/spec.js'

export const FORGE_DRAFT_TRANSITIONS: Record<string, string[]> = {
  draft: ['generated'],
  generated: ['validated', 'draft'],
  validated: ['generated', 'draft', 'in_review'],
  in_review: ['approved', 'rejected'],
  approved: ['published', 'draft'],
  rejected: ['draft'],
  published: [],
}

export type ForgeDraftStatus = keyof typeof FORGE_DRAFT_TRANSITIONS

type DraftRow = {
  draft_id: string
  owner_account_id: string
  module_id: string
  version: string
  title: string
  draft_json: unknown
  generated_manifest_json: unknown | null
  validation_json: unknown | null
  status: string
  package_sha256: string | null
  template_pin: string | null
  template_source_commit: string | null
  idempotency_key: string | null
  release_id: string | null
  created_at: Date
  updated_at: Date
}

type ReviewRow = {
  review_id: string
  draft_id: string
  package_sha256: string
  reviewer_account_id: string
  decision: 'approved' | 'rejected'
  reason: string | null
  decided_at: Date
  created_at: Date
}

type ForgeDraftAssetRow = {
  asset_id: string
  draft_id: string
  slot: string
  sha256: string
  size_bytes: number
  mime: string
  created_at: Date
  updated_at: Date
}

/** Draft statuses that may accept opening-media uploads - the same set patchDraft allows edits in. */
const FORGE_DRAFT_EDITABLE_STATUSES = ['draft', 'rejected', 'generated', 'validated', 'approved']

/** Mime the upload must carry for an opening asset path extension (opening.ts allowlist). */
const FORGE_OPENING_MIME_FOR_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
}

/**
 * Blob media_type for an upload mime. greenfield_release_asset_blobs
 * (migration 059) admits no video/quicktime, so a .mov upload rides as
 * application/octet-stream; the link row keeps the real mime.
 */
const FORGE_BLOB_MEDIA_TYPE_FOR_MIME: Record<string, string> = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/webp': 'image/webp',
  'video/mp4': 'video/mp4',
  'video/quicktime': 'application/octet-stream',
}

export function forgeDraftAssetDto(row: ForgeDraftAssetRow, path: string, replaced: boolean) {
  return {
    draftId: row.draft_id,
    slot: row.slot,
    path,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    mime: row.mime,
    replaced,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  }
}

export function forgeDraftDto(row: DraftRow, reviews: ReviewRow[] = []) {
  return {
    draftId: row.draft_id,
    ownerAccountId: row.owner_account_id,
    moduleId: row.module_id,
    version: row.version,
    title: row.title,
    status: row.status,
    packageSha256: row.package_sha256,
    templatePin: row.template_pin,
    templateSourceCommit: row.template_source_commit,
    releaseId: row.release_id,
    draft: row.draft_json,
    generatedManifest: row.generated_manifest_json,
    validation: row.validation_json,
    reviews: reviews.map(reviewDto),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  }
}

export function reviewDto(row: ReviewRow) {
  return {
    reviewId: row.review_id,
    draftId: row.draft_id,
    packageSha256: row.package_sha256,
    reviewerAccountId: row.reviewer_account_id,
    decision: row.decision,
    reason: row.reason,
    decidedAt: row.decided_at instanceof Date ? row.decided_at.toISOString() : String(row.decided_at),
  }
}

export class ForgeService {
  private readonly db: ModulaDb
  private readonly config: AppConfig | undefined
  private readonly publishers: GreenfieldModulePublisherService
  private readonly releases: GreenfieldModuleReleaseService
  private readonly signingKeys: GreenfieldPublisherSigningKeyService
  private readonly effects: EffectsService
  private readonly manifests = new GreenfieldModuleManifestService()

  constructor(db: ModulaDb, config?: AppConfig) {
    this.db = db
    this.config = config
    this.publishers = new GreenfieldModulePublisherService(db, config)
    // Null governance authority: the same construction the publisher
    // release-job processor uses for its publish path.
    this.releases = new GreenfieldModuleReleaseService(db)
    this.signingKeys = new GreenfieldPublisherSigningKeyService(db)
    this.effects = new EffectsService(db)
  }

  async requireAdminAccount(accountId: string): Promise<void> {
    await this.publishers.requireAdminAccount(accountId)
  }

  private async loadDraftForOwner(draftId: string, ownerAccountId: string): Promise<DraftRow> {
    const row = await this.db
      .selectFrom('forge_drafts')
      .selectAll()
      .where('draft_id', '=', draftId)
      .where('owner_account_id', '=', ownerAccountId)
      .executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', 'Forge draft not found')
    return row as unknown as DraftRow
  }

  private async loadDraft(draftId: string): Promise<DraftRow> {
    const row = await this.db.selectFrom('forge_drafts').selectAll().where('draft_id', '=', draftId).executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', 'Forge draft not found')
    return row as unknown as DraftRow
  }

  private async loadReviews(draftId: string): Promise<ReviewRow[]> {
    return (await this.db
      .selectFrom('forge_reviews')
      .selectAll()
      .where('draft_id', '=', draftId)
      .orderBy('decided_at', 'desc')
      .execute()) as unknown as ReviewRow[]
  }

  private async setStatus(draftId: string, status: string, patch: Record<string, unknown> = {}): Promise<DraftRow> {
    const now = new Date()
    await this.db
      .updateTable('forge_drafts')
      .set({status, updated_at: now, ...patch} as never)
      .where('draft_id', '=', draftId)
      .execute()
    return this.loadDraft(draftId)
  }

  /** Re-derive the generated bundle from the stored draft. The reviewed bytes are exactly the published bytes. */
  private async rederive(row: DraftRow): Promise<{input: ForgeDraftInput; generated: ForgeGeneratedModule}> {
    const input = resolveForgeOpeningAssets(parseForgeDraftInput(row.draft_json), await this.loadDraftAssets(row.draft_id))
    const generated = generateForgeModule(input, {
      templatePin: row.template_pin ?? FORGE_TEMPLATE_PIN,
      templateSourceCommit: row.template_source_commit ?? undefined,
    })
    return {input, generated}
  }

  /** Stored opening-media uploads for a draft, keyed by opening slot. */
  private async loadDraftAssets(draftId: string): Promise<Map<string, ForgeStoredOpeningAsset>> {
    const rows = (await this.db
      .selectFrom('forge_draft_assets')
      .selectAll()
      .where('draft_id', '=', draftId)
      .execute()) as unknown as ForgeDraftAssetRow[]
    return new Map(rows.map(row => [row.slot, {slot: row.slot, sha256: row.sha256, sizeBytes: row.size_bytes, mime: row.mime}]))
  }

  async createDraft(ownerAccountId: string, body: unknown, idempotencyKey?: string | null) {
    const input = parseForgeDraftInput(body)
    if (!usesReservedNamespace(input.moduleId)) {
      throw new ForgeCodegenError(
        'FORGE_UNGENERATABLE',
        `Forge only generates first-party modules (digital.modula.*) in Founder Alpha; ${input.moduleId} is outside the reserved namespaces`,
      )
    }
    if (idempotencyKey) {
      const replay = await this.db
        .selectFrom('forge_drafts')
        .selectAll()
        .where('owner_account_id', '=', ownerAccountId)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst()
      if (replay) {
        return {draft: forgeDraftDto(replay as unknown as DraftRow, await this.loadReviews(replay.draft_id)), replayed: true}
      }
    }
    const existing = await this.releases.getRelease(input.moduleId, input.version).catch(() => undefined)
    if (existing) {
      throw moduleError('CONFLICT', `Release ${input.moduleId}@${input.version} already exists`)
    }
    const now = new Date()
    const draftId = randomUUID()
    try {
      await this.db
        .insertInto('forge_drafts')
        .values({
          draft_id: draftId,
          owner_account_id: ownerAccountId,
          module_id: input.moduleId,
          version: input.version,
          title: input.name,
          draft_json: sql`${JSON.stringify(input)}::jsonb`,
          generated_manifest_json: null,
          validation_json: null,
          status: 'draft',
          package_sha256: null,
          template_pin: null,
          template_source_commit: null,
          idempotency_key: idempotencyKey ?? null,
          release_id: null,
          created_at: now,
          updated_at: now,
        } as never)
        .execute()
    } catch (error) {
      if (/duplicate key|unique constraint/i.test((error as Error).message)) {
        throw moduleError('CONFLICT', `A draft already exists for ${input.moduleId}@${input.version}`)
      }
      throw error
    }
    const row = await this.loadDraft(draftId)
    return {draft: forgeDraftDto(row), replayed: false}
  }

  /**
   * DESIGN §7 (module dependencies / Builder Programme read routes): the
   * caller's own Forge drafts plus a summary. Read-only; own-account rows
   * only. hasSubmitted = any draft in in_review | approved | rejected |
   * published.
   */
  async listOwnDrafts(ownerAccountId: string) {
    const rows = (await this.db
      .selectFrom('forge_drafts')
      .selectAll()
      .where('owner_account_id', '=', ownerAccountId)
      .orderBy('updated_at', 'desc')
      .execute()) as unknown as DraftRow[]
    const drafts = rows.map(row => ({
      draftId: row.draft_id,
      moduleId: row.module_id,
      version: row.version,
      status: row.status,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    }))
    const byStatus: Record<string, number> = {}
    for (const draft of drafts) byStatus[draft.status] = (byStatus[draft.status] ?? 0) + 1
    return {
      drafts,
      summary: {
        total: drafts.length,
        byStatus,
        hasDraft: drafts.length > 0,
        hasSubmitted: drafts.some(draft => ['in_review', 'approved', 'rejected', 'published'].includes(draft.status)),
        hasPublished: drafts.some(draft => draft.status === 'published'),
      },
    }
  }

  async getDraft(ownerAccountId: string, draftId: string) {
    const row = await this.loadDraftForOwner(draftId, ownerAccountId)
    return forgeDraftDto(row, await this.loadReviews(draftId))
  }

  async getDraftStatus(ownerAccountId: string, draftId: string) {
    const row = await this.loadDraftForOwner(draftId, ownerAccountId)
    const reviews = await this.loadReviews(draftId)
    return {
      draftId: row.draft_id,
      status: row.status,
      moduleId: row.module_id,
      version: row.version,
      packageSha256: row.package_sha256,
      templatePin: row.template_pin,
      releaseId: row.release_id,
      validationPassed: (row.validation_json as {passed?: boolean} | null)?.passed ?? null,
      latestReview: reviews[0] ? reviewDto(reviews[0]) : null,
    }
  }

  async patchDraft(ownerAccountId: string, draftId: string, body: unknown) {
    const row = await this.loadDraftForOwner(draftId, ownerAccountId)
    if (!FORGE_DRAFT_EDITABLE_STATUSES.includes(row.status)) {
      throw moduleError('CONFLICT', `Draft in status ${row.status} cannot be edited`)
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw moduleError('VALIDATION_FAILED', 'Draft patch must be a JSON object')
    }
    const current = parseForgeDraftInput(row.draft_json)
    const merged = {...current, ...(body as Record<string, unknown>)}
    const input = parseForgeDraftInput(merged)
    if (!usesReservedNamespace(input.moduleId)) {
      throw new ForgeCodegenError(
        'FORGE_UNGENERATABLE',
        `Forge only generates first-party modules (digital.modula.*) in Founder Alpha; ${input.moduleId} is outside the reserved namespaces`,
      )
    }
    // Any edit after generation clears the generated manifest and reopens
    // the draft. Editing an approved draft voids its approval: the publish
    // step refuses any approval whose hash no longer matches.
    const wasApproved = row.status === 'approved'
    const updated = await this.setStatus(draftId, 'draft', {
      module_id: input.moduleId,
      version: input.version,
      title: input.name,
      draft_json: sql`${JSON.stringify(input)}::jsonb`,
      generated_manifest_json: null,
      validation_json: null,
      package_sha256: null,
      template_pin: null,
      template_source_commit: null,
    })
    // P9: editing an approved draft voids its approval, so its listed
    // effects leave the browser until the draft is reviewed again.
    if (wasApproved) {
      await this.effects.withdrawForgeEffects(draftId)
    }
    return forgeDraftDto(updated, await this.loadReviews(draftId))
  }

  /**
   * Store one opening-media upload for a draft: the bytes go to the
   * content-addressed blob table, the link row records which opening slot
   * they fill. The upload must match the draft's declaration for that slot
   * - same sha256, same sizeBytes when the declaration states one - and
   * the mime, per-kind cap and 12 MiB total cap come from opening.ts.
   * A re-upload for the same slot replaces the link row; it is only
   * accepted when its bytes match the declaration, so it never changes
   * what generate would emit. Uploads never reset draft status.
   */
  async uploadDraftAsset(ownerAccountId: string, draftId: string, slot: string, bytes: Buffer, mime: string) {
    const row = await this.loadDraftForOwner(draftId, ownerAccountId)
    if (!FORGE_DRAFT_EDITABLE_STATUSES.includes(row.status)) {
      throw moduleError('CONFLICT', `Draft in status ${row.status} cannot accept uploads`)
    }
    const input = parseForgeDraftInput(row.draft_json)
    if (!input.opening) {
      throw moduleError('VALIDATION_FAILED', 'Draft declares no opening media assets')
    }
    const declared = collectOpeningAssets(input.opening)
    const slotOf = (path: string) => (path.startsWith('$.opening.') ? path.slice('$.opening.'.length) : path)
    const match = declared.find(({path}) => slotOf(path) === slot)
    if (!match) {
      throw moduleError('VALIDATION_FAILED', `Opening slot ${slot} is not a declared media asset for this draft`)
    }
    const asset = match.asset
    const extension = asset.path.split('.').at(-1)?.toLowerCase() ?? ''
    const expectedMime = FORGE_OPENING_MIME_FOR_EXTENSION[extension]
    if (!expectedMime) {
      throw moduleError('VALIDATION_FAILED', `Opening asset path ${asset.path} has an unsupported media extension`)
    }
    const cleanMime = mime.split(';')[0]?.trim().toLowerCase() ?? ''
    if (cleanMime !== expectedMime) {
      throw moduleError('VALIDATION_FAILED', `Upload for slot ${slot} must be ${expectedMime}, got ${cleanMime || mime}`)
    }
    if (bytes.length === 0) {
      throw moduleError('VALIDATION_FAILED', `Upload for slot ${slot} is empty`)
    }
    const kind = (OPENING_IMAGE_EXTENSIONS as readonly string[]).includes(extension) ? 'image' : 'video'
    const perKindCap = kind === 'image' ? OPENING_MAX_IMAGE_BYTES : OPENING_MAX_VIDEO_BYTES
    if (bytes.length > perKindCap) {
      throw moduleError(
        'VALIDATION_FAILED',
        `Opening ${kind} asset for slot ${slot} is ${bytes.length} bytes, over the ${perKindCap} byte cap`,
      )
    }
    const stored = await this.loadDraftAssets(draftId)
    const otherTotal = [...stored.values()].filter(upload => upload.slot !== slot).reduce((total, upload) => total + upload.sizeBytes, 0)
    if (otherTotal + bytes.length > OPENING_MAX_TOTAL_MEDIA_BYTES) {
      throw moduleError(
        'VALIDATION_FAILED',
        `Opening media for this draft would total ${otherTotal + bytes.length} bytes, over the ${OPENING_MAX_TOTAL_MEDIA_BYTES} byte cap`,
      )
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (sha256 !== asset.sha256) {
      throw moduleError('VALIDATION_FAILED', `Upload bytes for slot ${slot} do not match the declared sha256`)
    }
    if (typeof asset.sizeBytes === 'number' && asset.sizeBytes !== bytes.length) {
      throw moduleError(
        'VALIDATION_FAILED',
        `Upload for slot ${slot} is ${bytes.length} bytes, but the declaration states ${asset.sizeBytes}`,
      )
    }
    const now = new Date()
    const blobMediaType = FORGE_BLOB_MEDIA_TYPE_FOR_MIME[cleanMime] ?? 'application/octet-stream'
    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('greenfield_release_asset_blobs')
        .values({sha256, media_type: blobMediaType, byte_size: bytes.length, bytes, created_at: now} as never)
        .onConflict(oc => oc.column('sha256').doNothing())
        .execute()
      await trx
        .insertInto('forge_draft_assets')
        .values({
          asset_id: randomUUID(),
          draft_id: draftId,
          slot,
          sha256,
          size_bytes: bytes.length,
          mime: cleanMime,
          created_at: now,
          updated_at: now,
        } as never)
        .onConflict(oc =>
          oc.columns(['draft_id', 'slot']).doUpdateSet({sha256, size_bytes: bytes.length, mime: cleanMime, updated_at: now}),
        )
        .execute()
    })
    const saved = (await this.db
      .selectFrom('forge_draft_assets')
      .selectAll()
      .where('draft_id', '=', draftId)
      .where('slot', '=', slot)
      .executeTakeFirstOrThrow()) as unknown as ForgeDraftAssetRow
    return {asset: forgeDraftAssetDto(saved, asset.path, stored.has(slot)), replaced: stored.has(slot)}
  }

  async generate(ownerAccountId: string, draftId: string) {
    const row = await this.loadDraftForOwner(draftId, ownerAccountId)
    if (!['draft', 'generated', 'validated'].includes(row.status)) {
      throw moduleError('CONFLICT', `Draft in status ${row.status} cannot be generated`)
    }
    const input = resolveForgeOpeningAssets(parseForgeDraftInput(row.draft_json), await this.loadDraftAssets(draftId))
    const existing = await this.releases.getRelease(input.moduleId, input.version).catch(() => undefined)
    if (existing) {
      throw new ForgeCodegenError(
        'FORGE_UNGENERATABLE',
        `Release ${input.moduleId}@${input.version} already exists; corrections are new versions`,
      )
    }
    const generated = generateForgeModule(input)
    const updated = await this.setStatus(draftId, 'generated', {
      generated_manifest_json: sql`${JSON.stringify(generated.manifest)}::jsonb`,
      validation_json: null,
      package_sha256: generated.packageSha256,
      template_pin: generated.templatePin,
      template_source_commit: generated.templateSourceCommit,
    })
    return {
      ...forgeDraftDto(updated, await this.loadReviews(draftId)),
      packageSha256: generated.packageSha256,
      templatePin: generated.templatePin,
    }
  }

  async validate(ownerAccountId: string, draftId: string) {
    const row = await this.loadDraftForOwner(draftId, ownerAccountId)
    if (!['generated', 'validated'].includes(row.status)) {
      throw moduleError('CONFLICT', `Draft in status ${row.status} cannot be validated; generate it first`)
    }
    if (row.template_pin !== FORGE_TEMPLATE_PIN) {
      throw new ForgeCodegenError(
        'FORGE_TEMPLATE_STALE',
        'The pinned template changed since this draft was generated; regenerate before validating',
      )
    }
    const {input, generated} = await this.rederive(row)
    if (generated.packageSha256 !== row.package_sha256) {
      throw moduleError('CONFLICT', 'Stored package hash does not match the re-derived package; regenerate')
    }
    const result = validateGeneratedModule(input, generated)
    // Signature-readiness statement pre-check: the publisher will sign
    // exactly these inputs, so prove they build a well-formed statement.
    // No signature is created or required here.
    try {
      buildPublisherReleaseStatement({
        manifest: generated.manifest,
        sourceSha: generated.manifest.source.commit,
        artifactSha256: generated.packageSha256,
        productManifestSha256: generated.productManifestSha256,
        frontendSha256: generated.frontendSha256,
        signingKeyId: 'forge-readiness-check',
      })
    } catch (error) {
      result.checks.find(c => c.id === 'signature-readiness')?.failures.push(`Statement inputs are malformed: ${(error as Error).message}`)
      const readiness = result.checks.find(c => c.id === 'signature-readiness')
      if (readiness) readiness.passed = false
      result.passed = false
    }
    // DESIGN §6 (module dependencies): the dependencies check runs AFTER
    // the pure validateGeneratedModule() result because it needs the
    // published registry (this service has DB access; the pure function
    // does not). It runs the real resolver over the generated manifest.
    // A cycle (with path) or a required dependency with no published
    // satisfying version fails the check — and therefore validation, so
    // the draft cannot be submitted. Optional deps are listed, never
    // failing. The details list every declared dependency; this is what
    // reviewers see in validation_json.
    const dependencyPlan = await new GreenfieldModuleDependencyResolver(this.db).resolve({
      moduleId: input.moduleId,
      manifest: generated.manifest,
    })
    const declaredDependencies = dependencyPlan.dependencies
      .filter(dependency => (dependency.relation === 'requires' || dependency.relation === 'optional') && !dependency.provides && dependency.moduleId !== 'unknown')
      .map(dependency => ({
        id: dependency.resolvedModuleId ?? dependency.moduleId,
        versionRange: dependency.requestedRange,
        kind: dependency.optional ? 'optional' as const : 'required' as const,
        resolvedVersion: dependency.resolvedVersion,
      }))
    const dependencyFailures: string[] = []
    if (dependencyPlan.circular) {
      dependencyFailures.push(`DEPENDENCY_CYCLE: ${dependencyPlan.cyclePath.join(' -> ')}`)
    }
    for (const dependency of declaredDependencies) {
      if (dependency.kind === 'required' && dependency.resolvedVersion === null) {
        dependencyFailures.push(`Required dependency ${dependency.id}@${dependency.versionRange} has no published version satisfying its range`)
      }
    }
    for (const error of dependencyPlan.errors) {
      if (error.startsWith('DEPENDENCY_CYCLE') || error.startsWith('Required dependency ')) continue
      if (!dependencyFailures.includes(error)) dependencyFailures.push(error)
    }
    result.checks.push({
      id: 'dependencies',
      name: 'Declared dependencies resolve against the published registry',
      passed: dependencyFailures.length === 0,
      failures: dependencyFailures,
      details: declaredDependencies,
    })
    if (dependencyFailures.length > 0) result.passed = false
    const updated = result.passed
      ? await this.setStatus(draftId, 'validated', {validation_json: sql`${JSON.stringify(result)}::jsonb`})
      : await this.setStatus(draftId, 'generated', {validation_json: sql`${JSON.stringify(result)}::jsonb`})
    return {...forgeDraftDto(updated, await this.loadReviews(draftId)), validation: result}
  }

  async submitForReview(ownerAccountId: string, draftId: string) {
    const row = await this.loadDraftForOwner(draftId, ownerAccountId)
    if (row.status !== 'validated') {
      throw moduleError('CONFLICT', `Draft in status ${row.status} cannot be submitted for review; validate it first`)
    }
    const validation = row.validation_json as {passed?: boolean} | null
    if (!validation?.passed) {
      throw moduleError('CONFLICT', 'Draft validation did not pass; submit is not allowed')
    }
    const {generated} = await this.rederive(row)
    if (generated.packageSha256 !== row.package_sha256) {
      throw moduleError('CONFLICT', 'Package hash changed since validation; regenerate and re-validate')
    }
    const updated = await this.setStatus(draftId, 'in_review')
    return forgeDraftDto(updated, await this.loadReviews(draftId))
  }

  async listReviewQueue(adminAccountId: string) {
    await this.requireAdminAccount(adminAccountId)
    const rows = await this.db
      .selectFrom('forge_drafts')
      .selectAll()
      .where('status', '=', 'in_review')
      .orderBy('created_at', 'asc')
      .execute()
    const items = []
    for (const row of rows as unknown as DraftRow[]) {
      items.push(forgeDraftDto(row, await this.loadReviews(row.draft_id)))
    }
    return {items, total: items.length}
  }

  async approve(adminAccountId: string, draftId: string, reason?: unknown) {
    await this.requireAdminAccount(adminAccountId)
    const row = await this.loadDraft(draftId)
    if (row.status !== 'in_review') {
      throw moduleError('CONFLICT', `Draft in status ${row.status} is not awaiting review`)
    }
    const {input, generated} = await this.rederive(row)
    if (generated.packageSha256 !== row.package_sha256 || !row.package_sha256) {
      throw moduleError('CONFLICT', 'Package hash changed since submission; the draft must be re-validated and re-submitted')
    }
    // P9: an effects-bearing draft lists its effects in the browser on
    // approval. Slugs are globally unique, so a slug already claimed by
    // another draft (or the Modula pack) is refused BEFORE any write —
    // the sync below then cannot fail on a conflict and leave an
    // approved draft with unlisted effects.
    const validatedEffects = (input.effects ?? []).map(effect => validateEffectDefinition(effect))
    if (validatedEffects.length > 0) {
      await this.effects.assertEffectSlugsAvailable(row.module_id, validatedEffects.map(effect => effect.effectId))
    }
    const now = new Date()
    await this.db
      .insertInto('forge_reviews')
      .values({
        review_id: randomUUID(),
        draft_id: draftId,
        package_sha256: row.package_sha256,
        reviewer_account_id: adminAccountId,
        decision: 'approved',
        reason: typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : null,
        decided_at: now,
        created_at: now,
      } as never)
      .execute()
    const updated = await this.setStatus(draftId, 'approved')
    // P9: the approval is the listing gate for effects (the spec is data
    // served from the registry; the signed publish still governs the
    // containing module). See syncForgeEffectsOnApproval. The sync runs
    // even when the draft declares no effects: a new version that drops
    // every effect must withdraw the module's previously listed rows,
    // and the sync's module-scoped withdrawal is what does that.
    const owner = await this.db
      .selectFrom('greenfield_accounts')
      .select('primary_handle')
      .where('account_id', '=', row.owner_account_id)
      .executeTakeFirst()
    await this.effects.syncForgeEffectsOnApproval({
      draftId,
      moduleId: row.module_id,
      packageSha256: row.package_sha256!,
      reviewerAccountId: adminAccountId,
      ownerAccountId: row.owner_account_id,
      ownerHandle: owner?.primary_handle ?? null,
      effects: validatedEffects,
    })
    return forgeDraftDto(updated, await this.loadReviews(draftId))
  }

  async reject(adminAccountId: string, draftId: string, reason: unknown) {
    await this.requireAdminAccount(adminAccountId)
    if (typeof reason !== 'string' || !reason.trim()) {
      throw moduleError('VALIDATION_FAILED', 'A rejection reason is required')
    }
    const row = await this.loadDraft(draftId)
    if (row.status !== 'in_review') {
      throw moduleError('CONFLICT', `Draft in status ${row.status} is not awaiting review`)
    }
    const {generated} = await this.rederive(row)
    if (generated.packageSha256 !== row.package_sha256 || !row.package_sha256) {
      throw moduleError('CONFLICT', 'Package hash changed since submission; the draft must be re-validated and re-submitted')
    }
    const now = new Date()
    await this.db
      .insertInto('forge_reviews')
      .values({
        review_id: randomUUID(),
        draft_id: draftId,
        package_sha256: row.package_sha256,
        reviewer_account_id: adminAccountId,
        decision: 'rejected',
        reason: reason.trim().slice(0, 500),
        decided_at: now,
        created_at: now,
      } as never)
      .execute()
    const updated = await this.setStatus(draftId, 'rejected')
    return forgeDraftDto(updated, await this.loadReviews(draftId))
  }

  async publish(ownerAccountId: string, draftId: string, body: unknown) {
    const row = await this.loadDraftForOwner(draftId, ownerAccountId)
    if (row.status !== 'approved') {
      throw new ForgeCodegenError(
        'FORGE_NOT_APPROVED',
        row.status === 'published'
          ? `Draft is already published${row.release_id ? ` as ${row.release_id}` : ''}`
          : `Draft in status ${row.status} cannot be published; it needs a recorded approval first`,
      )
    }
    if (row.template_pin !== FORGE_TEMPLATE_PIN) {
      throw new ForgeCodegenError('FORGE_TEMPLATE_STALE', 'The pinned template changed since approval; regenerate, re-validate and re-submit')
    }
    const reviews = await this.loadReviews(draftId)
    const approval = reviews.find(r => r.decision === 'approved')
    if (!approval || approval.package_sha256 !== row.package_sha256) {
      throw new ForgeCodegenError('FORGE_APPROVAL_STALE', 'No approval covers the current package bytes; re-submit for review')
    }
    const {input, generated} = await this.rederive(row)
    if (generated.packageSha256 !== row.package_sha256) {
      throw new ForgeCodegenError('FORGE_APPROVAL_STALE', 'Package bytes changed after approval; re-submit for review')
    }
    // Monetisation agreement (§2.2, M1): the re-derived package's runtime
    // behaviour must match its declaration (draft = adapter manifest =
    // product manifest). A mismatch is a publish blocker: the refusal is
    // recorded in the review record and the approval is voided, so the
    // draft must be re-validated and re-submitted with a matching
    // declaration. Checked before any signature work, so a mismatched
    // package never reaches the publisher's signing step.
    const monetisationFailures = monetisationAgreementFailures(input, generated)
    if (monetisationFailures.length > 0) {
      const reason = `Monetisation mismatch: ${monetisationFailures.join('; ')}`
      const now = new Date()
      await this.db
        .insertInto('forge_reviews')
        .values({
          review_id: randomUUID(),
          draft_id: draftId,
          package_sha256: row.package_sha256,
          reviewer_account_id: ownerAccountId,
          decision: 'rejected',
          reason: reason.slice(0, 500),
          decided_at: now,
          created_at: now,
        } as never)
        .execute()
      await this.setStatus(draftId, 'generated', {
        validation_json: sql`${JSON.stringify({passed: false, monetisationMismatch: monetisationFailures})}::jsonb`,
      })
      throw new ForgeCodegenError('FORGE_MONETISATION_MISMATCH', reason)
    }
    // Signature is required. The server never signs: the caller supplies an
    // externally-made Ed25519 signature and the server only verifies it.
    const signatureBody = (body as {signature?: unknown} | null)?.signature
    if (!signatureBody) {
      throw new ForgeCodegenError('FORGE_SIGNATURE_REQUIRED', 'Publish requires a publisher Ed25519 signature; unsigned publish is refused')
    }
    const signatureInput = normalizeSignatureInput(signatureBody)
    if (!signatureInput) {
      throw new ForgeCodegenError('FORGE_SIGNATURE_REQUIRED', 'Publish requires a publisher Ed25519 signature; unsigned publish is refused')
    }
    // First verification: over the re-derived statement, before any write.
    const statement = buildPublisherReleaseStatement({
      manifest: generated.manifest,
      sourceSha: generated.manifest.source.commit,
      artifactSha256: generated.packageSha256,
      productManifestSha256: generated.productManifestSha256,
      frontendSha256: generated.frontendSha256,
      signingKeyId: signatureInput.keyId,
    })
    const verification = await this.signingKeys.verify(statement, signatureInput, new Date())
    if (verification.state !== 'verified') {
      throw new ForgeCodegenError(
        'FORGE_SIGNATURE_INVALID',
        `Release signature rejected (${verification.state}): ${verification.detail}`,
      )
    }
    const {moduleId, version} = generated.manifest
    const existing = await this.releases.getRelease(moduleId, version).catch(() => undefined)
    if (existing) {
      if (existing.releaseSha256 !== generated.packageSha256) {
        throw moduleError('CONFLICT', `Release ${moduleId}@${version} already exists with different bytes; corrections are new versions`)
      }
      if (existing.releaseState === 'published') {
        // Idempotent retry: a previous publish attempt already succeeded.
        // Ingest here too: a first attempt may have published the release
        // and then failed before ingest ran, and a release without its MPS
        // ingestion + frontend rows is not installable (trust: invalid).
        // Ingest is idempotent for an already-ingested release.
        await this.ingestPublishedRelease(generated, existing.releaseId)
        const updated = await this.setStatus(draftId, 'published', {release_id: existing.releaseId})
        return this.publishResponse(updated, existing, generated)
      }
      // Same bytes, still pending/verified: resume the flow below.
    } else {
      // Second verification happens inside importPendingReview, which
      // refuses any signature that does not verify against the registered
      // ACTIVE key. The manifest itself is stored unsigned: the signature
      // travels in the evidence only, so the generated bytes never change.
      const manifest = this.manifests.parse(generated.manifest)
      await this.releases.importPendingReview(manifest, {
        repository: generated.manifest.source.repository,
        releaseTag: generated.manifest.source.releaseTag ?? `${moduleId}-v${version}`,
        releaseCommit: generated.manifest.source.commit,
        artifactSha256: generated.packageSha256,
        manifestSha256: generated.manifest.integrity.manifestSha256,
        productManifestSha256: generated.productManifestSha256,
        frontendSha256: generated.frontendSha256,
        signature: signatureInput,
      })
    }
    // Third verification, from registry facts, then the registry publish.
    const verified = await this.releases.verifyRelease(moduleId, version)
    if (verified.releaseState !== 'verified') {
      throw moduleError('VALIDATION_FAILED', `Release ${moduleId}@${version} could not be verified (state ${verified.releaseState})`)
    }
    const published = await this.releases.publishRelease(moduleId, version)
    if (published.releaseState !== 'published') {
      throw moduleError('VALIDATION_FAILED', `Release ${moduleId}@${version} could not be published (state ${published.releaseState})`)
    }
    // Store the exact package bytes the digest covers, so the published
    // release is installable. Idempotent: a retry never duplicates the blob.
    const now = new Date()
    await this.db
      .insertInto('greenfield_release_asset_blobs')
      .values({sha256: generated.packageSha256, media_type: 'application/json', byte_size: generated.packageBytes.length, bytes: generated.packageBytes, created_at: now} as never)
      .onConflict(oc => oc.column('sha256').doNothing())
      .execute()
    await this.db
      .insertInto('greenfield_release_artifacts')
      .values({
        artifact_id: `release:${published.releaseId}:module-package`,
        release_id: published.releaseId,
        kind: 'module-package',
        sha256: generated.packageSha256,
        filename: `${moduleId}-${version}.forge-package.json`,
        access_class: 'installation',
        required_for_offline_launch: true,
        created_at: now,
      } as never)
      .onConflict(oc => oc.column('artifact_id').doNothing())
      .execute()
    // MPS ingest for the published release: without the ingestion +
    // frontend rows, install-time trust reports signature: invalid and the
    // module cannot be installed (packages proof, headline defect).
    await this.ingestPublishedRelease(generated, published.releaseId)
    const updated = await this.setStatus(draftId, 'published', {release_id: published.releaseId})
    return this.publishResponse(updated, published, generated)
  }

  /**
   * Run MPS ingest for a Forge-published release, binding the ingestion +
   * frontend rows to the registry release so install-time trust can verify
   * the signed statement against them. Idempotent: re-ingesting an
   * already-ingested release returns the stored ingestion.
   */
  private async ingestPublishedRelease(generated: ForgeGeneratedModule, releaseId: string): Promise<void> {
    await new GreenfieldMpsIngestService(this.db).ingest({
      filename: 'modula.product.json',
      bytes: generated.productManifestBytes,
      releaseId,
      frontend: {path: 'frontend/frontend.manifest.json', bytes: generated.frontendBytes},
    })
  }

  private publishResponse(draft: DraftRow, release: {releaseId: string; moduleId: string; version: string; releaseState: string; releaseSha256: string | null}, generated: ForgeGeneratedModule) {
    return {
      draft: forgeDraftDto(draft),
      release: {
        releaseId: release.releaseId,
        moduleId: release.moduleId,
        version: release.version,
        releaseState: release.releaseState,
        releaseSha256: release.releaseSha256,
        artifactSha256: generated.packageSha256,
        productManifestSha256: generated.productManifestSha256,
        frontendSha256: generated.frontendSha256,
        signatureState: 'signed',
      },
    }
  }

  /** Test/ops helper: reproduce the package bytes for a stored draft. */
  async packageBytesForDraft(draftId: string): Promise<Buffer> {
    const row = await this.loadDraft(draftId)
    const {generated} = await this.rederive(row)
    const manifest = generated.manifest
    return packageBytesForStoredManifest(manifest, generated.productManifest, generated.packageJson)
  }

  /** Re-derive helper for tests: the stored manifest's package digest, recomputed from stored rows. */
  async storedPackageDigest(draftId: string): Promise<string> {
    const row = await this.loadDraft(draftId)
    const {generated} = await this.rederive(row)
    return sha256Hex(packageBytesForStoredManifest(generated.manifest, generated.productManifest, generated.packageJson))
  }
}
