import type {GreenfieldExtensionTrust} from '@modula/greenfield-contracts'
import type {ModulaDb} from '../database/client.js'
import {ExtensionRegistry} from './extension-registry.js'
import {trustAllowsExecution} from './trust-policy.js'

/**
 * Browser-extension aliases (SERVER-REQUIREMENTS §4.1).
 *
 * The iOS in-app browser probes `GET /v1/browser-extensions/capabilities`
 * and then loads `GET /v1/browser-extensions` as its catalogue. The backend
 * previously exposed the catalogue only under `/v1/extensions`, with no
 * global capabilities probe on that path, so the host failed closed on a 404.
 *
 * Both routes are additive aliases: they reuse the exact handler behind
 * `GET /v1/extensions` (`ExtensionRegistry.listPublished`) and project each
 * published row into the catalogue item shape the app decodes
 * (`id, name, version, schemaVersion, declarativeNetRequest,
 * hostPermissions, trusted`). No fields are invented: `id` is the extension
 * slug, `name`/`version` come from the published version row, and
 * `declarativeNetRequest` / `hostPermissions` are read from the stored
 * manifest when present (empty arrays otherwise). The server manifest has no
 * browser-rule fields of its own; a future published browser extension
 * carries them in its manifest and lights up with no code change.
 *
 * Probe semantics: `enabled` is true exactly when the projected catalogue
 * contains at least one trusted item — i.e. there is something the host can
 * actually load. `trusted` comes from the extension catalogue's trust level
 * (`firstParty` / `verifiedPublisher` allow execution); a published version
 * with no catalogue row carries no trust signal, so it is not trusted
 * (fail closed). When nothing is ready the probe returns
 * `{enabled: false, schemaVersion: 1}` with 200, never 404.
 *
 * No migration: the probe derives `enabled` live from published rows, so no
 * stored state is needed. Install state stays on-device, as today — these
 * aliases do not add server-side install-state tracking.
 */
export const BROWSER_EXTENSION_SCHEMA_VERSION = 1

export type BrowserExtensionCatalogueItem = {
  id: string
  name: string
  version: string
  schemaVersion: 1
  declarativeNetRequest: unknown[]
  hostPermissions: string[]
  trusted: boolean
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

export function toBrowserExtensionCatalogueItem(
  row: PublishedExtensionRow,
  trust: string | null,
): BrowserExtensionCatalogueItem {
  const manifest = asManifestRecord(row.manifest)
  const name = typeof manifest.name === 'string' && manifest.name.length > 0 ? manifest.name : row.slug
  return {
    id: row.slug,
    name,
    version: row.version,
    schemaVersion: BROWSER_EXTENSION_SCHEMA_VERSION,
    declarativeNetRequest: Array.isArray(manifest.declarativeNetRequest) ? manifest.declarativeNetRequest : [],
    hostPermissions: asStringArray(manifest.hostPermissions),
    trusted: trust !== null && trustAllowsExecution(trust as GreenfieldExtensionTrust),
  }
}

export async function listBrowserExtensions(db: ModulaDb): Promise<BrowserExtensionCatalogueItem[]> {
  const published = (await new ExtensionRegistry(db).listPublished()) as PublishedExtensionRow[]
  const slugs = [...new Set(published.map(row => row.slug))]
  const trustBySlug = new Map<string, string>()
  if (slugs.length > 0) {
    const catalogueRows = await db
      .selectFrom('greenfield_extension_catalogue')
      .select(['slug', 'trust'])
      .where('slug', 'in', slugs)
      .execute()
    for (const catalogueRow of catalogueRows) trustBySlug.set(catalogueRow.slug, catalogueRow.trust)
  }
  return published.map(row => toBrowserExtensionCatalogueItem(row, trustBySlug.get(row.slug) ?? null))
}

export function browserExtensionsCapabilities(items: BrowserExtensionCatalogueItem[]): {
  enabled: boolean
  schemaVersion: 1
} {
  return {enabled: items.some(item => item.trusted), schemaVersion: BROWSER_EXTENSION_SCHEMA_VERSION}
}
