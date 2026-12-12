import {sql} from 'kysely'

import {resolveCanonicalModuleId} from '@modula/greenfield-contracts'
import {compareSemver} from '@modula/greenfield-module-manifest'
import type {ModulaDb} from '../../database/client.js'
import {uuidv7} from '../../lib/uuidv7.js'

/**
 * Find 24: the Product Hub / Gubic product page as structured, updatable,
 * REVIEWED metadata (migration 183).
 *
 * What already existed and is reused, not duplicated: registry releases for
 * every product kind including games, immutable content-addressed
 * presentation assets (054/059) served by the registry, MPS release notes,
 * module reviews with admin hide/unhide moderation (113/121), and publisher
 * ownership (047). What this adds is only the genuine gap: a subtitle and a
 * promotional line a builder can update without republishing a release, up
 * to three previews each with a required poster frame, screenshots that say
 * whether they are light or dark, feature-specific Hub links, developer
 * responses to reviews, per-locale pages, and What's New for the version the
 * person actually keeps (version sovereignty: downgrading or locking a
 * version changes which notes are "yours", the newest notes stay separate).
 *
 * Trust rules, all server-side:
 * - A revision is pending until an admin moderator approves it. Only the
 *   newest approved revision is served, so promo text never bypasses review.
 * - Price/discount claims are refused in updatable copy and developer
 *   responses as defence in depth (a regex is never the whole gate: human
 *   moderation of revisions is): price truth lives in the release
 *   monetisation declaration, never in marketing copy.
 * - Media are references to already-ingested presentation assets of a
 *   published/superseded release of the SAME product, with bytes present.
 *   No external URLs, no other product's art, and an asset whose release is
 *   later revoked/quarantined silently drops out of the served page.
 * - Playback policy is part of the contract: muted autoplay only, and the
 *   client must honour Reduce Motion and data saving (poster first).
 * - Developer responses need publisher access, are hideable by a moderator,
 *   and are never served while the review or the response is hidden.
 */

export const PRODUCT_PAGE_MAX_SUBTITLE = 30
export const PRODUCT_PAGE_MAX_PROMO = 170
export const PRODUCT_PAGE_MAX_PREVIEWS = 3
export const PRODUCT_PAGE_MAX_SCREENSHOTS = 10
export const PRODUCT_PAGE_MAX_FEATURES = 12
export const PRODUCT_PAGE_DEFAULT_LOCALE = 'en'

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

const LOCALE = /^[a-z]{2,3}(-[A-Z]{2})?$/
const FEATURE_SLUG = /^[a-z][a-z0-9-]{1,47}$/
// Money or discount claims: a currency symbol/code/word next to a number, a
// percentage/percent off or discount, "save N%", or sale/"free trial"-style
// price promises belong to the reviewed release monetisation, not to
// updatable copy. Targeted, not bare words: "point of sale", "discount
// tracker" and "save 50 hours" are ordinary copy and must pass. This is
// defence in depth only -- mandatory human moderation is the real gate.
const PRICE_CLAIM = /(?:[£$€¥]\s*\d|\d(?:[.,]\d+)?\s*(?:£|\$|€|gbp|usd|eur|ron|pounds?|euros?|dollars?|lei|pence|cents?)\b|\b(?:gbp|usd|eur|ron)\s*\d|\d+\s*(?:%|percent)\s*(?:off|discount|savings?)\b|\bsave\s+(?:up to\s+)?\d+\s*(?:%|percent\b)|\bdiscount(?:ed)?\s+(?:of\s+)?\d|\bhalf[- ]price\b|\bfree trial\b|\b(?:on sale|sale price|sale ends|special offer|limited[- ]time offer|buy one get one)\b)/i

// Mirrors developers/service.ts (PRODUCT_LISTING_ROLES / PUBLISHER_ACCESS_ROLES,
// not exported there): a product page is listing copy, so DESIGNER edits it
// and RELEASE_MANAGER does not; a developer response speaks for the
// publisher, so it takes publisher access and DESIGNER is excluded.
const LISTING_ROLES: readonly string[] = ['OWNER', 'ADMIN', 'DESIGNER', 'DEVELOPER']
const PUBLISHER_ROLES: readonly string[] = ['OWNER', 'ADMIN', 'DEVELOPER', 'RELEASE_MANAGER']

export function parseProductPageLocale(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return PRODUCT_PAGE_DEFAULT_LOCALE
  if (typeof value !== 'string') return null
  const parts = value.trim().split(/[-_]/)
  const normalised = parts.length === 2 ? `${parts[0]!.toLowerCase()}-${parts[1]!.toUpperCase()}` : value.trim().toLowerCase()
  return LOCALE.test(normalised) ? normalised : null
}

export function containsPriceClaim(value: string): boolean {
  return PRICE_CLAIM.test(value)
}

function cleanText(value: unknown, max: number, field: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') fail('VALIDATION_FAILED', `${field} must be text`)
  const trimmed = (value as string).trim().replace(/\s+/g, ' ')
  if (!trimmed) return null
  if (trimmed.length > max) fail('VALIDATION_FAILED', `${field} is at most ${max} characters`)
  if (containsPriceClaim(trimmed)) {
    fail('VALIDATION_FAILED', `${field} must not state a price or discount; price truth comes from the reviewed release`)
  }
  return trimmed
}

type MediaRef = {assetId: string; releaseId: string}
type PreviewRef = {video: MediaRef; poster: MediaRef}
type ScreenshotRef = MediaRef & {appearance: 'light' | 'dark' | 'any'}
type FeatureRef = {slug: string; title: string; summary: string; screenshotAssetIds: string[]}
type StoredMedia = {previews: PreviewRef[]; screenshots: ScreenshotRef[]}

function record(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null
}

export function parseFeatureSlug(value: unknown): string | null {
  return typeof value === 'string' && FEATURE_SLUG.test(value) ? value : null
}

type ReleaseRow = {
  release_id: string; module_id: string; version: string; publisher_id: string
  release_state: string; release_channel: string; product_kind: string
  published_at: Date | string | null; extension_version_id: string
}
type AssetRow = {
  asset_id: string; release_id: string; role: string; media_type: string
  sha256: string | null; width: number | null; height: number | null
  alt_text: string | null; development_asset: boolean; release_state: string
}
type RevisionRow = {
  revision_id: string; product_id: string; publisher_id: string; locale: string
  subtitle: string | null; promo_line: string | null; media: StoredMedia
  features: FeatureRef[]; state: string; review_reason: string | null
  reviewed_at: Date | string | null; created_at: Date | string; updated_at: Date | string
}

type ReleaseOrder = Pick<ReleaseRow, 'release_id' | 'version' | 'release_state' | 'release_channel' | 'published_at'>

/**
 * The one deterministic "current" release of a product: published only
 * (a draft/revoked release never decides anything), stable channel first,
 * then highest semver, newest published_at, and release_id as the final
 * tie-break. The read path and every authorisation decision use this same
 * row, so which publisher is authorised never depends on row order.
 */
export function latestPublishedRelease<T extends ReleaseOrder>(releases: readonly T[]): T | null {
  const at = (r: T) => (r.published_at ? new Date(r.published_at).getTime() : 0)
  return releases.filter(r => r.release_state === 'published').sort((a, b) =>
    (a.release_channel === 'stable' ? 0 : 1) - (b.release_channel === 'stable' ? 0 : 1)
    || compareSemver(b.version, a.version)
    || at(b) - at(a)
    || a.release_id.localeCompare(b.release_id))[0] ?? null
}

export class ProductPageService {
  constructor(private readonly db: ModulaDb, private readonly publicApiUrl?: string | null) {}

  // --- reads ---------------------------------------------------------------

  async getProductPage(productIdInput: string, accountId: string, localeInput?: unknown) {
    const locale = parseProductPageLocale(localeInput)
    if (!locale) fail('VALIDATION_FAILED', 'locale must look like en or ro-RO')
    const productId = resolveCanonicalModuleId(productIdInput)
    const releases = await this.releasesFor(productId)
    const latestOrNull = latestPublishedRelease(releases)
    if (!latestOrNull) fail('NOT_FOUND', 'No published product with that id')
    const latest = latestOrNull!

    let revision = await this.approvedRevision(productId, locale!)
    let servedLocale = locale!
    if (!revision && locale!.includes('-')) {
      servedLocale = locale!.split('-')[0]!
      revision = await this.approvedRevision(productId, servedLocale)
    }
    if (!revision && servedLocale !== PRODUCT_PAGE_DEFAULT_LOCALE) {
      servedLocale = PRODUCT_PAGE_DEFAULT_LOCALE
      revision = await this.approvedRevision(productId, servedLocale)
    }

    const kept = await this.keptRelease(accountId, releases)
    const [media, keptNotes, latestNotes] = await Promise.all([
      revision ? this.serveMedia(productId, revision.media) : Promise.resolve({previews: [], screenshots: []}),
      kept ? this.releaseNotes(kept.release_id) : Promise.resolve(null),
      this.releaseNotes(latest.release_id),
    ])
    const features = (revision?.features ?? []).map(f => ({
      ...f,
      hubPath: `/hub/products/${encodeURIComponent(productId)}/features/${f.slug}`,
    }))
    return {
      productId,
      productKind: latest.product_kind,
      publisherId: latest.publisher_id,
      requestedLocale: locale,
      locale: revision ? servedLocale : null,
      revisionId: revision?.revision_id ?? null,
      subtitle: revision?.subtitle ?? null,
      promoLine: revision?.promo_line ?? null,
      previews: media.previews,
      screenshots: media.screenshots,
      features,
      playback: {autoplayMutedOnly: true, posterFirst: true, respectReduceMotion: true, respectDataSaving: true},
      whatsNew: {
        // The version this person actually keeps - locked, downgraded or
        // simply not updated. Never silently replaced by the newest notes.
        kept: kept ? {version: kept.version, channel: kept.release_channel, notes: keptNotes ?? [], updateAvailable: compareSemver(latest.version, kept.version) > 0} : null,
        latest: {version: latest.version, channel: latest.release_channel, notes: latestNotes ?? []},
      },
    }
  }

  async getFeature(productIdInput: string, slugInput: string, accountId: string, localeInput?: unknown) {
    const slug = parseFeatureSlug(slugInput)
    if (!slug) fail('NOT_FOUND', 'No such feature')
    const page = await this.getProductPage(productIdInput, accountId, localeInput)
    const feature = page.features.find(f => f.slug === slug)
    if (!feature) fail('NOT_FOUND', 'No such feature on the approved product page')
    return {
      productId: page.productId, locale: page.locale, feature,
      screenshots: page.screenshots.filter(s => feature!.screenshotAssetIds.includes(s.assetId)),
      subtitle: page.subtitle, promoLine: page.promoLine,
    }
  }

  // --- publisher submissions ------------------------------------------------

  async submitRevision(productIdInput: string, accountId: string, body: Record<string, any>) {
    const productId = resolveCanonicalModuleId(productIdInput)
    const locale = parseProductPageLocale(body.locale)
    if (!locale) fail('VALIDATION_FAILED', 'locale must look like en or ro-RO')
    const publisherId = (await this.latestPublished(productId)).publisher_id
    await this.requirePublisherAccess(accountId, publisherId, LISTING_ROLES)

    const subtitle = cleanText(body.subtitle, PRODUCT_PAGE_MAX_SUBTITLE, 'subtitle')
    const promoLine = cleanText(body.promoLine, PRODUCT_PAGE_MAX_PROMO, 'promoLine')
    const media = await this.validateMedia(productId, body.media)
    const features = this.validateFeatures(body.features, media)
    if (!subtitle && !promoLine && !features.length && !media.previews.length && !media.screenshots.length) {
      fail('VALIDATION_FAILED', 'A revision must change something')
    }
    const revisionId = uuidv7()
    try {
      await sql`
        INSERT INTO greenfield_product_page_revisions
          (revision_id, product_id, publisher_id, locale, subtitle, promo_line, media, features, submitted_by_account_id)
        VALUES (${revisionId}, ${productId}, ${publisherId}, ${locale}, ${subtitle}, ${promoLine},
                ${JSON.stringify(media)}::jsonb, ${JSON.stringify(features)}::jsonb, ${accountId})
      `.execute(this.db)
    } catch (error: any) {
      if (String(error?.code) === '23505') fail('CONFLICT', 'A revision for this product and locale is already awaiting review')
      throw error
    }
    return {revisionId, productId, locale, state: 'pending', subtitle, promoLine, media, features}
  }

  async listOwnRevisions(productIdInput: string, accountId: string) {
    const productId = resolveCanonicalModuleId(productIdInput)
    // Published only, like the read path: a draft-only product is a 404
    // here too, so its existence is not probeable through this route.
    const latest = await this.latestPublished(productId)
    await this.requirePublisherAccess(accountId, latest.publisher_id, LISTING_ROLES)
    const {rows} = await sql<RevisionRow>`
      SELECT * FROM greenfield_product_page_revisions WHERE product_id = ${productId}
      ORDER BY created_at DESC LIMIT 50`.execute(this.db)
    return {revisions: rows.map(r => this.revisionView(r))}
  }

  // --- moderation ------------------------------------------------------------

  async listRevisionQueue(stateInput?: unknown) {
    const state = stateInput === undefined || stateInput === '' ? 'pending' : String(stateInput)
    if (!['pending', 'approved', 'rejected'].includes(state)) fail('VALIDATION_FAILED', 'state must be pending, approved or rejected')
    const {rows} = await sql<RevisionRow>`
      SELECT * FROM greenfield_product_page_revisions WHERE state = ${state}
      ORDER BY created_at ASC LIMIT 100`.execute(this.db)
    return {revisions: rows.map(r => this.revisionView(r))}
  }

  async decideRevision(revisionId: string, adminAccountId: string, decision: 'approved' | 'rejected', reasonInput?: unknown) {
    const reason = typeof reasonInput === 'string' && reasonInput.trim() ? reasonInput.trim().slice(0, 500) : null
    if (decision === 'rejected' && !reason) fail('VALIDATION_FAILED', 'A rejection needs a reason the publisher can act on')
    const {rows} = await sql<RevisionRow>`
      UPDATE greenfield_product_page_revisions
      SET state = ${decision}, reviewed_by_account_id = ${adminAccountId},
          review_reason = ${reason}, reviewed_at = NOW(), updated_at = NOW()
      WHERE revision_id = ${revisionId} AND state = 'pending'
      RETURNING *`.execute(this.db)
    if (!rows.length) fail('NOT_FOUND', 'No pending revision with that id')
    return this.revisionView(rows[0]!)
  }

  // --- developer responses -----------------------------------------------------

  async upsertDeveloperResponse(productIdInput: string, reviewId: string, accountId: string, bodyInput: unknown) {
    const productId = resolveCanonicalModuleId(productIdInput)
    if (typeof bodyInput !== 'string' || !bodyInput.trim() || bodyInput.trim().length > 1000) {
      fail('VALIDATION_FAILED', 'A developer response is 1 to 1000 characters')
    }
    if (containsPriceClaim((bodyInput as string).trim())) {
      fail('VALIDATION_FAILED', 'A developer response must not state a price or discount; price truth comes from the reviewed release')
    }
    // Authorisation before any review/moderation state is revealed.
    const publisherId = (await this.latestPublished(productId)).publisher_id
    await this.requirePublisherAccess(accountId, publisherId, PUBLISHER_ROLES)
    const {rows: reviews} = await sql<{review_id: string; module_id: string; hidden_at: Date | null}>`
      SELECT review_id, module_id, hidden_at FROM greenfield_module_reviews WHERE review_id = ${reviewId}`.execute(this.db)
    const review = reviews[0]
    if (!review || resolveCanonicalModuleId(review.module_id) !== productId) fail('NOT_FOUND', 'No such review for this product')
    if (review.hidden_at) fail('CONFLICT', 'This review is hidden by moderation')
    const {rows} = await sql<any>`
      INSERT INTO greenfield_review_developer_responses
        (response_id, review_id, product_id, publisher_id, author_account_id, body)
      VALUES (${uuidv7()}, ${reviewId}, ${productId}, ${publisherId}, ${accountId}, ${(bodyInput as string).trim()})
      ON CONFLICT (review_id) DO UPDATE
        SET body = EXCLUDED.body, author_account_id = EXCLUDED.author_account_id, updated_at = NOW()
        WHERE greenfield_review_developer_responses.hidden_at IS NULL
      RETURNING response_id, review_id, body, created_at, updated_at`.execute(this.db)
    if (!rows.length) fail('CONFLICT', 'This response is hidden by moderation and cannot be edited')
    return this.responseView(rows[0])
  }

  async deleteDeveloperResponse(productIdInput: string, reviewId: string, accountId: string) {
    const productId = resolveCanonicalModuleId(productIdInput)
    const latest = await this.latestPublished(productId)
    await this.requirePublisherAccess(accountId, latest.publisher_id, PUBLISHER_ROLES)
    // A moderator hide is not advisory: the conditional DELETE refuses a
    // hidden response, so hide -> delete -> repost cannot resurrect it.
    // Only a moderator unhide makes the response deletable/editable again.
    const result = await sql`
      DELETE FROM greenfield_review_developer_responses
      WHERE review_id = ${reviewId} AND product_id = ${productId} AND hidden_at IS NULL`.execute(this.db)
    if (!Number(result.numAffectedRows ?? 0)) {
      const {rows} = await sql<{hidden_at: Date | null}>`
        SELECT hidden_at FROM greenfield_review_developer_responses
        WHERE review_id = ${reviewId} AND product_id = ${productId}`.execute(this.db)
      if (rows.length) fail('CONFLICT', 'This response is hidden by moderation and cannot be deleted')
      fail('NOT_FOUND', 'No developer response on that review')
    }
    return {deleted: true}
  }

  async listDeveloperResponses(productIdInput: string) {
    const productId = resolveCanonicalModuleId(productIdInput)
    const {rows} = await sql<any>`
      SELECT d.response_id, d.review_id, d.body, d.publisher_id, d.created_at, d.updated_at,
             p.display_name AS publisher_name
      FROM greenfield_review_developer_responses d
      JOIN greenfield_module_reviews r ON r.review_id = d.review_id AND r.hidden_at IS NULL
      JOIN greenfield_publishers p ON p.publisher_id = d.publisher_id
      WHERE d.product_id = ${productId} AND d.hidden_at IS NULL
      ORDER BY d.created_at DESC LIMIT 200`.execute(this.db)
    return {responses: rows.map(r => ({...this.responseView(r), publisherId: r.publisher_id, publisherName: r.publisher_name}))}
  }

  async setResponseHidden(responseId: string, adminAccountId: string, hidden: boolean, reasonInput?: unknown) {
    const reason = typeof reasonInput === 'string' && reasonInput.trim() ? reasonInput.trim().slice(0, 500) : null
    const {rows} = hidden
      ? await sql<any>`UPDATE greenfield_review_developer_responses
          SET hidden_at = NOW(), hidden_by_account_id = ${adminAccountId}, hidden_reason = ${reason}, updated_at = NOW()
          WHERE response_id = ${responseId} RETURNING response_id, review_id, body, created_at, updated_at, hidden_at`.execute(this.db)
      : await sql<any>`UPDATE greenfield_review_developer_responses
          SET hidden_at = NULL, hidden_by_account_id = NULL, hidden_reason = NULL, updated_at = NOW()
          WHERE response_id = ${responseId} RETURNING response_id, review_id, body, created_at, updated_at, hidden_at`.execute(this.db)
    if (!rows.length) fail('NOT_FOUND', 'No developer response with that id')
    return {...this.responseView(rows[0]), hidden: Boolean(rows[0].hidden_at)}
  }

  // --- internals ---------------------------------------------------------------

  private revisionView(r: RevisionRow) {
    return {
      revisionId: r.revision_id, productId: r.product_id, publisherId: r.publisher_id, locale: r.locale,
      subtitle: r.subtitle, promoLine: r.promo_line, media: r.media, features: r.features,
      state: r.state, reviewReason: r.review_reason,
      reviewedAt: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null,
      createdAt: new Date(r.created_at).toISOString(),
    }
  }

  private responseView(r: any) {
    return {
      responseId: r.response_id, reviewId: r.review_id, body: r.body,
      createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString(),
    }
  }

  private async latestPublished(productId: string): Promise<ReleaseRow> {
    const latest = latestPublishedRelease(await this.releasesFor(productId))
    if (!latest) fail('NOT_FOUND', 'No published product with that id')
    return latest!
  }

  private async releasesFor(productId: string): Promise<ReleaseRow[]> {
    const {rows} = await sql<ReleaseRow>`
      SELECT release_id, module_id, version, publisher_id, release_state, release_channel,
             product_kind, published_at, extension_version_id
      FROM greenfield_module_releases WHERE module_id = ${productId}`.execute(this.db)
    return rows
  }

  private async approvedRevision(productId: string, locale: string): Promise<RevisionRow | null> {
    const {rows} = await sql<RevisionRow>`
      SELECT * FROM greenfield_product_page_revisions
      WHERE product_id = ${productId} AND locale = ${locale} AND state = 'approved'
      ORDER BY reviewed_at DESC, revision_id DESC LIMIT 1`.execute(this.db)
    return rows[0] ?? null
  }

  private async keptRelease(accountId: string, releases: ReleaseRow[]): Promise<ReleaseRow | null> {
    if (!releases.length) return null
    const ids = releases.map(r => r.extension_version_id)
    const {rows} = await sql<{extension_version_id: string}>`
      SELECT extension_version_id FROM greenfield_extension_installations
      WHERE account_id = ${accountId} AND status NOT IN ('removed','uninstalled','notInstalled')
        AND extension_version_id = ANY(${ids}::text[])
      ORDER BY updated_at DESC LIMIT 1`.execute(this.db)
    return releases.find(r => r.extension_version_id === rows[0]?.extension_version_id) ?? null
  }

  private async releaseNotes(releaseId: string): Promise<string[]> {
    const {rows} = await sql<{manifest: any}>`
      SELECT manifest FROM greenfield_mps_ingestions WHERE release_id = ${releaseId} LIMIT 1`.execute(this.db)
    const notes = record(rows[0]?.manifest)?.release?.notes
    if (Array.isArray(notes)) return notes.filter((n): n is string => typeof n === 'string' && Boolean(n.trim()))
    return typeof notes === 'string' && notes.trim() ? [notes.trim()] : []
  }

  private async assetsFor(productId: string, assetIds: string[]): Promise<Map<string, AssetRow>> {
    if (!assetIds.length) return new Map()
    const {rows} = await sql<AssetRow>`
      SELECT a.asset_id, a.release_id, a.role, a.media_type, a.sha256, a.width, a.height,
             a.alt_text, a.development_asset, r.release_state
      FROM greenfield_release_presentation_assets a
      JOIN greenfield_module_releases r ON r.release_id = a.release_id AND r.module_id = ${productId}
      JOIN greenfield_release_asset_blobs b ON b.sha256 = a.sha256
      WHERE a.asset_id = ANY(${assetIds}::text[])
        AND r.release_state IN ('published','superseded')`.execute(this.db)
    return new Map(rows.map(r => [r.asset_id, r]))
  }

  private assetView(a: AssetRow) {
    const path = `/v1/registry/releases/${encodeURIComponent(a.release_id)}/assets/${encodeURIComponent(a.asset_id)}`
    return {
      assetId: a.asset_id, releaseId: a.release_id, role: a.role,
      url: this.publicApiUrl ? `${this.publicApiUrl.replace(/\/+$/, '')}${path}` : path,
      mediaType: a.media_type, sha256: a.sha256, width: a.width, height: a.height,
      alt: a.alt_text, developmentAsset: a.development_asset,
    }
  }

  private async serveMedia(productId: string, media: StoredMedia) {
    const stored = record(media) ?? {}
    const previews: PreviewRef[] = Array.isArray(stored.previews) ? stored.previews : []
    const screenshots: ScreenshotRef[] = Array.isArray(stored.screenshots) ? stored.screenshots : []
    const assets = await this.assetsFor(productId, [
      ...previews.flatMap(p => [p.video?.assetId, p.poster?.assetId]),
      ...screenshots.map(s => s.assetId),
    ].filter(Boolean) as string[])
    return {
      // A preview without its poster (or with a revoked release) is not served.
      previews: previews.flatMap(p => {
        const video = assets.get(p.video?.assetId); const poster = assets.get(p.poster?.assetId)
        return video && poster ? [{video: this.assetView(video), poster: this.assetView(poster), autoplay: 'muted-only' as const}] : []
      }),
      screenshots: screenshots.flatMap(s => {
        const asset = assets.get(s.assetId)
        return asset ? [{...this.assetView(asset), appearance: s.appearance}] : []
      }),
    }
  }

  private async validateMedia(productId: string, input: unknown): Promise<StoredMedia> {
    const media = record(input) ?? {}
    const previewsIn = Array.isArray(media.previews) ? media.previews : []
    const shotsIn = Array.isArray(media.screenshots) ? media.screenshots : []
    if (previewsIn.length > PRODUCT_PAGE_MAX_PREVIEWS) fail('VALIDATION_FAILED', `At most ${PRODUCT_PAGE_MAX_PREVIEWS} previews`)
    if (shotsIn.length > PRODUCT_PAGE_MAX_SCREENSHOTS) fail('VALIDATION_FAILED', `At most ${PRODUCT_PAGE_MAX_SCREENSHOTS} screenshots`)
    const idOf = (v: unknown) => typeof v === 'string' && v.length <= 256 ? v : null
    const wanted: string[] = []
    for (const p of previewsIn) { wanted.push(idOf(record(p)?.videoAssetId) ?? '', idOf(record(p)?.posterAssetId) ?? '') }
    for (const s of shotsIn) wanted.push(idOf(record(s)?.assetId) ?? '')
    if (wanted.some(id => !id)) fail('VALIDATION_FAILED', 'Every preview needs a videoAssetId and a posterAssetId; every screenshot an assetId')
    if (new Set(wanted).size !== wanted.length) fail('VALIDATION_FAILED', 'An asset can appear only once on a product page')
    const assets = await this.assetsFor(productId, wanted)
    const need = (assetId: string, roles: string[], types: string[], what: string): MediaRef => {
      const a = assets.get(assetId)
      if (!a) fail('VALIDATION_FAILED', `${what} ${assetId} is not an ingested asset of a published release of this product`)
      if (!roles.includes(a!.role) || !types.includes(a!.media_type)) {
        fail('VALIDATION_FAILED', `${what} must be ${roles.join(' or ')} (${types.join(', ')})`)
      }
      return {assetId: a!.asset_id, releaseId: a!.release_id}
    }
    const images = ['image/png', 'image/jpeg', 'image/webp']
    return {
      previews: previewsIn.map(p => ({
        video: need(record(p)!.videoAssetId, ['product.video-preview'], ['video/mp4', 'video/webm'], 'Preview'),
        poster: need(record(p)!.posterAssetId, ['product.screenshot', 'product.cover', 'product.hero'], images, 'Poster frame'),
      })),
      screenshots: shotsIn.map(s => {
        const appearance = record(s)?.appearance ?? 'any'
        if (!['light', 'dark', 'any'].includes(appearance)) fail('VALIDATION_FAILED', 'screenshot appearance is light, dark or any')
        return {...need(record(s)!.assetId, ['product.screenshot'], images, 'Screenshot'), appearance}
      }),
    }
  }

  private validateFeatures(input: unknown, media: StoredMedia): FeatureRef[] {
    if (input === undefined || input === null) return []
    if (!Array.isArray(input) || input.length > PRODUCT_PAGE_MAX_FEATURES) {
      fail('VALIDATION_FAILED', `features is a list of at most ${PRODUCT_PAGE_MAX_FEATURES}`)
    }
    const shotIds = new Set(media.screenshots.map(s => s.assetId))
    const seen = new Set<string>()
    return (input as unknown[]).map(item => {
      const f = record(item)
      const slug = parseFeatureSlug(f?.slug)
      if (!slug || seen.has(slug)) fail('VALIDATION_FAILED', 'Each feature needs a unique slug like offline-sync')
      seen.add(slug!)
      const title = cleanText(f?.title, 60, 'feature title')
      const summary = cleanText(f?.summary, 280, 'feature summary')
      if (!title || !summary) fail('VALIDATION_FAILED', 'Each feature needs a title and a summary')
      if (f?.screenshotAssetIds !== undefined && !Array.isArray(f.screenshotAssetIds)) {
        fail('VALIDATION_FAILED', 'feature screenshotAssetIds is a list')
      }
      const ids = Array.isArray(f?.screenshotAssetIds) ? f!.screenshotAssetIds : []
      // Capped at this revision's screenshot count before deduping, so a
      // revision cannot store a body-sized array of repeats of one valid id.
      if (ids.length > shotIds.size) {
        fail('VALIDATION_FAILED', 'A feature can show at most the screenshots on this revision')
      }
      if (ids.some((id: unknown) => typeof id !== 'string' || !shotIds.has(id))) {
        fail('VALIDATION_FAILED', 'A feature can only show screenshots that are on this revision')
      }
      return {slug: slug!, title: title!, summary: summary!, screenshotAssetIds: [...new Set(ids as string[])]}
    })
  }

  /** Direct owner, or an ACTIVE member of an owning organisation holding
   *  one of the given roles (LISTING_ROLES for page copy, PUBLISHER_ROLES
   *  for developer responses -- see the role constants above). */
  private async requirePublisherAccess(accountId: string, publisherId: string, roles: readonly string[]) {
    const {rows} = await sql<{ok: boolean}>`
      SELECT EXISTS (
        SELECT 1 FROM greenfield_publisher_owners o
        WHERE o.publisher_id = ${publisherId} AND (
          o.account_id = ${accountId}
          OR EXISTS (SELECT 1 FROM greenfield_developer_organisation_memberships m
                     WHERE m.organisation_id = o.organisation_id AND m.account_id = ${accountId}
                       AND m.state = 'ACTIVE'
                       AND m.role = ANY(${[...roles]}::text[]))
        )
      ) AS ok`.execute(this.db)
    if (!rows[0]?.ok) fail('FORBIDDEN', 'Publisher access to this product is required')
  }
}
