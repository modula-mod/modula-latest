import type {GreenfieldExtensionTrust} from '@modula/greenfield-contracts'
import type {ModulaDb} from '../database/client.js'
import {ExtensionRegistry} from './extension-registry.js'
import {trustAllowsExecution} from './trust-policy.js'

/**
 * Browser-extension catalogue projection (SERVER-REQUIREMENTS §4.1, design §3.3).
 *
 * The iOS in-app browser probes `GET /v1/browser-extensions/capabilities`
 * and then loads `GET /v1/browser-extensions` as its catalogue. The native
 * decoder (`BrowserExtensionManifest`) requires `matches` and filters on
 * `isTrusted = reviewStatus == "approved" && signature non-empty` — so the
 * projection emits the native manifest shape, not just the legacy fields:
 *
 * - `matches` — host patterns from the manifest's `browser` section, falling
 *   back to the legacy top-level `hostPermissions` when no `browser` section
 *   exists (legacy-only manifests keep projecting; the registry validator
 *   requires the two to agree when both are present).
 * - `blockRules` — content rules from `browser.blockRules`, falling back to
 *   the legacy top-level `declarativeNetRequest`.
 * - `css` / `pageActions` / `reader` / `publisherName` / `summary` — from
 *   the `browser` section (publisherName falls back to the module
 *   publisher's display name, summary to the module description).
 * - `reviewStatus` / `signature` — derived from the release's governed
 *   review + verified Ed25519 signature (see below), never stamped into the
 *   catalogue row. Both are omitted unless the release is `published` AND
 *   carries a signature row with `verification_state = 'verified'` AND
 *   catalogue trust allows execution (firstParty / verifiedPublisher).
 *   Anything else fails closed: the native drops the item.
 *
 * The legacy fields (`declarativeNetRequest`, `hostPermissions`, `trusted`)
 * stay in the response for back-compat; the native decoder ignores the
 * extras. `schemaVersion` stays `1` (native requires `<= 1`).
 *
 * Probe semantics: `enabled` is true exactly when the projected catalogue
 * contains at least one item the host can actually load — trusted
 * (`firstParty` / `verifiedPublisher` catalogue trust allows execution) AND
 * carrying an approved verified release signature (the native host drops
 * anything else). Trust alone is not loadable: before B-D2 the probe
 * reported enabled on catalogue trust alone, so the first signed module
 * release would have made a non-browser module look like an installable
 * browser extension. When nothing is loadable the probe returns
 * `{enabled: false, schemaVersion: 1}` with 200, never 404.
 *
 * Catalogue hygiene (B-D2): the projection only includes manifests that
 * declare browser-extension behaviour (`isBrowserExtensionManifest`) and
 * only the latest published version per slug — a plain module release can
 * never surface here, and duplicate per-version rows cannot either.
 *
 * No migration: the probe derives `enabled` live from published rows, so no
 * stored state is needed. Install state stays on-device, as today — these
 * aliases do not add server-side install-state tracking.
 */
export const BROWSER_EXTENSION_SCHEMA_VERSION = 1

export type BrowserExtensionPageAction = {
  id: string
  title: string
  symbol?: string
  kind: 'open_url' | 'share_to_modula'
  urlTemplate?: string
}

export type BrowserExtensionReaderTweaks = {
  hideImages?: boolean
  font?: 'serif' | 'sans' | 'rounded'
}

export type BrowserExtensionCatalogueItem = {
  id: string
  name: string
  version: string
  schemaVersion: 1
  /** Host patterns the native decoder requires (never omitted, possibly empty). */
  matches: string[]
  /** WKContentRuleList JSON (never omitted, possibly empty). */
  blockRules: unknown[]
  css?: string
  pageActions?: BrowserExtensionPageAction[]
  reader?: BrowserExtensionReaderTweaks
  publisherName?: string
  summary?: string
  /** Present only for a published release with a verified signature (see above). */
  reviewStatus?: 'approved'
  /** The verified Ed25519 release signature; present only with reviewStatus. */
  signature?: string
  declarativeNetRequest: unknown[]
  hostPermissions: string[]
  trusted: boolean
}

/** A verified release signature, as the projection exposes it to the native host. */
export type BrowserExtensionSignature = {
  reviewStatus: 'approved'
  signature: string
}

type PublishedExtensionRow = {
  slug: string
  version: string
  manifest: unknown
}

function asManifestRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      // A malformed stored manifest projects as an empty manifest, never 500s.
    }
  }
  return {}
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

function asBrowserSection(manifest: Record<string, unknown>): Record<string, unknown> | null {
  const browser = manifest.browser
  return browser && typeof browser === 'object' && !Array.isArray(browser) ? (browser as Record<string, unknown>) : null
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Whether a stored catalogue manifest declares browser-extension behaviour:
 * a `browser` section, a `browserExtensions` contribution entry, or the
 * legacy browser fields. Used by the lifecycle carve-out (a browser
 * extension executes nothing server-side, so it is admitted on trust alone)
 * — it is not a trust decision by itself.
 */
export function isBrowserExtensionManifest(manifest: unknown): boolean {
  const record = asManifestRecord(manifest)
  if (asBrowserSection(record)) return true
  const contributions = record.contributions
  if (contributions && typeof contributions === 'object' && !Array.isArray(contributions)) {
    const group = (contributions as Record<string, unknown>).browserExtensions
    if (Array.isArray(group) && group.length > 0) return true
  }
  if (Array.isArray(record.declarativeNetRequest) && record.declarativeNetRequest.length > 0) return true
  if (asStringArray(record.hostPermissions).length > 0) return true
  return false
}

export function toBrowserExtensionCatalogueItem(
  row: PublishedExtensionRow,
  trust: string | null,
  signature: BrowserExtensionSignature | null = null,
): BrowserExtensionCatalogueItem {
  const manifest = asManifestRecord(row.manifest)
  const browser = asBrowserSection(manifest)
  // Canonical source is the `browser` section; legacy top-level fields are
  // the fallback for manifests written before it existed. The registry
  // validator requires the two to agree when both are present, so the
  // projection never has to choose between conflicting values.
  const legacyRules = Array.isArray(manifest.declarativeNetRequest) ? manifest.declarativeNetRequest : []
  const legacyHosts = asStringArray(manifest.hostPermissions)
  // Host patterns are lowercase by contract; lowercase defensively so a
  // legacy manifest with mixed-case hosts still projects a matchable shape.
  const matches =
    browser && Array.isArray(browser.matches)
      ? asStringArray(browser.matches).map(match => match.toLowerCase())
      : legacyHosts.map(match => match.toLowerCase())
  const blockRules = browser && Array.isArray(browser.blockRules) ? browser.blockRules : legacyRules
  const name = typeof manifest.name === 'string' && manifest.name.length > 0 ? manifest.name : row.slug
  const publisher = asManifestRecord(manifest.publisher)
  const item: BrowserExtensionCatalogueItem = {
    id: row.slug,
    name,
    version: row.version,
    schemaVersion: BROWSER_EXTENSION_SCHEMA_VERSION,
    matches,
    blockRules,
    declarativeNetRequest: legacyRules,
    hostPermissions: legacyHosts,
    trusted: trust !== null && trustAllowsExecution(trust as GreenfieldExtensionTrust),
  }
  if (browser) {
    const css = asNonEmptyString(browser.css)
    if (css !== undefined) item.css = css
    if (Array.isArray(browser.pageActions) && browser.pageActions.length > 0) {
      item.pageActions = browser.pageActions as BrowserExtensionPageAction[]
    }
    if (browser.reader && typeof browser.reader === 'object' && !Array.isArray(browser.reader)) {
      item.reader = browser.reader as BrowserExtensionReaderTweaks
    }
  }
  const publisherName = asNonEmptyString(browser?.publisherName) ?? asNonEmptyString(publisher.displayName)
  if (publisherName !== undefined) item.publisherName = publisherName
  const summary = asNonEmptyString(browser?.summary) ?? asNonEmptyString(manifest.description)
  if (summary !== undefined) item.summary = summary
  if (signature) {
    item.reviewStatus = signature.reviewStatus
    item.signature = signature.signature
  }
  return item
}

function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(/[^0-9A-Za-z]+/).filter(part => part.length > 0)
  const pa = parts(a)
  const pb = parts(b)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? ''
    const y = pb[i] ?? ''
    if (x === y) continue
    const nx = /^\d+$/.test(x) ? Number(x) : null
    const ny = /^\d+$/.test(y) ? Number(y) : null
    if (nx !== null && ny !== null) return nx - ny
    return x < y ? -1 : 1
  }
  return 0
}

/**
 * B-D2 catalogue hygiene, as a pure function so it is unit-testable without
 * a database: keep only rows whose manifest declares browser-extension
 * behaviour, and keep only the latest published version per slug.
 */
export function selectBrowserExtensionRows(rows: PublishedExtensionRow[]): PublishedExtensionRow[] {
  const latestBySlug = new Map<string, PublishedExtensionRow>()
  for (const row of rows) {
    if (!isBrowserExtensionManifest(row.manifest)) continue
    const current = latestBySlug.get(row.slug)
    if (!current || compareVersions(row.version, current.version) > 0) latestBySlug.set(row.slug, row)
  }
  return [...latestBySlug.values()]
}

export async function listBrowserExtensions(db: ModulaDb): Promise<BrowserExtensionCatalogueItem[]> {
  const published = selectBrowserExtensionRows(
    (await new ExtensionRegistry(db).listPublished()) as PublishedExtensionRow[],
  )
  const slugs = [...new Set(published.map(row => row.slug))]
  const trustBySlug = new Map<string, string>()
  // Verified release signatures, keyed `moduleId@version`. reviewStatus is
  // "approved" exactly when the release is published AND its Ed25519
  // signature is present with verification_state 'verified'. The join reads
  // the release + signature tables live; nothing is stamped into the
  // catalogue row at publish time (that would duplicate the governed review
  // state and could go stale on revocation).
  const signatureByKey = new Map<string, BrowserExtensionSignature>()
  if (slugs.length > 0) {
    const catalogueRows = await db
      .selectFrom('greenfield_extension_catalogue')
      .select(['slug', 'trust'])
      .where('slug', 'in', slugs)
      .execute()
    for (const catalogueRow of catalogueRows) trustBySlug.set(catalogueRow.slug, catalogueRow.trust)
    const signatureRows = await db
      .selectFrom('greenfield_module_releases')
      .innerJoin(
        'greenfield_module_release_signatures',
        'greenfield_module_release_signatures.release_id',
        'greenfield_module_releases.release_id',
      )
      .select([
        'greenfield_module_releases.module_id',
        'greenfield_module_releases.version',
        'greenfield_module_release_signatures.signature',
      ])
      .where('greenfield_module_releases.module_id', 'in', slugs)
      .where('greenfield_module_releases.release_state', '=', 'published')
      .where('greenfield_module_release_signatures.verification_state', '=', 'verified')
      .execute()
    for (const signatureRow of signatureRows) {
      signatureByKey.set(`${signatureRow.module_id}@${signatureRow.version}`, {
        reviewStatus: 'approved',
        signature: signatureRow.signature,
      })
    }
  }
  return published.map(row => {
    const trust = trustBySlug.get(row.slug) ?? null
    const verified = signatureByKey.get(`${row.slug}@${row.version}`) ?? null
    // A verified signature on a catalogue row whose trust does not allow
    // execution stays hidden: reviewStatus is only exposed when the
    // catalogue trust and the verified signature agree (fail closed).
    const signature =
      verified !== null && trust !== null && trustAllowsExecution(trust as GreenfieldExtensionTrust) ? verified : null
    return toBrowserExtensionCatalogueItem(row, trust, signature)
  })
}

export function browserExtensionsCapabilities(items: BrowserExtensionCatalogueItem[]): {
  enabled: boolean
  schemaVersion: 1
} {
  // Host-loadable means the native trust gate would keep the item: trusted
  // catalogue row AND an approved verified signature. Anything less renders
  // the honest empty state on device, so the probe must not claim enabled.
  const loadable = items.some(
    item => item.trusted && item.reviewStatus === 'approved' && typeof item.signature === 'string' && item.signature.length > 0,
  )
  return {enabled: loadable, schemaVersion: BROWSER_EXTENSION_SCHEMA_VERSION}
}
