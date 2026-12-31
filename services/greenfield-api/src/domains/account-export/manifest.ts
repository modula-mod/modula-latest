import {createHash} from 'node:crypto'

/**
 * Find 113, manifest slice: a manifest-led personal export.
 *
 * The account export already exists as one on-demand, step-up-gated JSON
 * document scoped to the requesting account. What it lacked was a way to
 * check the document you received: which sections are in it, how much is
 * in each, whether a section was truncated, what is deliberately left
 * out, and whether the bytes changed after download. This builds that
 * manifest from the exact payload being returned — never from a second
 * query — so a section can never be listed that is not present, and a
 * checksum can never describe different data.
 *
 * Honest limits, stated rather than implied: this is not a ZIP, there is
 * no background job, expiring link or media bundle, and the checksums
 * detect accidental or later alteration of a section; they are not a
 * signature and prove nothing about who produced the file.
 */

export type AccountExportManifestSection = {
  name: string
  /** Rows in the section when it is a list, otherwise null. */
  itemCount: number | null
  /** True only where the export itself reports that more rows exist. */
  truncated: boolean
  /** SHA-256 of the section in the canonical form described below. */
  sha256: string
}

export type AccountExportManifest = {
  format: 'modula.account-export-manifest.v1'
  exportFormat: string
  exportedAt: string
  checksumAlgorithm: 'sha256'
  canonicalisation: string
  sections: AccountExportManifestSection[]
  /** Categories never included, even though the data belongs to the account. */
  excluded: string[]
  readme: string
}

/**
 * Kept in step with the exclusions documented in service.ts. Named as
 * categories only: the manifest must never become a place a secret, a
 * storage key or another person's private data can appear.
 */
export const ACCOUNT_EXPORT_EXCLUDED = [
  'password hashes',
  'access, refresh and device push tokens',
  'signing keys and certificate signatures',
  'passkey, TOTP and recovery secrets',
  'challenge and verifier hashes',
  'mailbox credentials',
  'the Moliboo DNA seed',
  'module installation config and secret references',
  'module record data payloads',
  'attachment storage keys',
  'message bodies and subjects',
  'Nodus backup ciphertext, nonces and key salt',
  'IP hashes, user-agents and free-form diagnostics',
] as const

const CANONICALISATION =
  'JSON with object keys sorted by UTF-16 code unit (JavaScript string order) at every depth, ' +
  'arrays in export order, ' +
  'no insignificant whitespace, undefined object members omitted, encoded as UTF-8. ' +
  'Dates are already ISO 8601 strings in the export.'

const README =
  'This is your modula account export, generated on demand for your account only. ' +
  'The manifest lists every section in the document, how many items each list holds, ' +
  'whether a section was truncated at the export limit, and a SHA-256 checksum of each ' +
  'section so you can tell whether your copy changed after download. Checksums are not ' +
  'a signature. Credentials and the other categories named in manifest.excluded are ' +
  'never included. Message bodies are not in this export; encrypted messages can only ' +
  'be exported from a device that holds the keys.'

/** Deterministic JSON: same value in, same string out, whatever the key order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    // JSON.stringify(undefined) is undefined, not a string; a section that
    // is absent is not listed at all, and undefined inside an array is
    // null in JSON, so mirror JSON exactly.
    return JSON.stringify(value === undefined ? null : value) as string
  }
  if (value instanceof Date) return JSON.stringify(value.toISOString())
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
}

export function sectionSha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

/**
 * Every key the export actually writes into `truncated`, mapped to the
 * top-level manifest section that holds the data. service.ts records the
 * exact sections below plus four finance lists nested under `finance`;
 * moliboo-data.ts records fourteen lists nested under `molibooData`
 * (Genesis itself is the separate, uncapped `moliboo` section). A parent
 * is truncated when any of its nested lists is, so the manifest can never
 * report a capped section as complete. Keep this in step with the
 * `take()` calls in service.ts and the `section()` calls in
 * moliboo-data.ts; a section not named here falls back to its own name.
 */
const SECTION_TRUNCATION_KEYS: Record<string, readonly string[]> = {
  profiles: ['profiles'],
  posts: ['posts'],
  comments: ['comments'],
  messages: ['messages'],
  attachments: ['attachments'],
  records: ['records'],
  finance: [
    'financeEntries',
    'financeInvoices',
    'financeInvoiceLines',
    'financeInvoicePayments',
  ],
  molibooData: [
    'molibooCareActions',
    'molibooInventory',
    'molibooUserOutfits',
    'molibooEquipped',
    'molibooActiveBuffs',
    'molibooEvents',
    'molibooQuestProgress',
    'molibooFriendship',
    'molibooCreatorCharacters',
    'molibooMarketplaceAdoptions',
    'molibooMarketplaceEditionCopies',
    'molibooMarketplaceAccessoryOwnership',
    'molibooMarketplaceCertificates',
    'molibooMarketplaceTransfers',
  ],
}

/**
 * Build the manifest from the payload exactly as it will be returned,
 * before the manifest itself is attached. `format`, `exportedAt` and
 * `accountId` are document metadata, not data sections, and `counts` /
 * `truncated` are summaries of the sections, so none of them is listed
 * as a section of its own.
 */
export function buildAccountExportManifest(payload: {
  format: string
  exportedAt: string
  truncated?: Record<string, boolean>
  [key: string]: unknown
}): AccountExportManifest {
  const metadata = new Set(['format', 'exportedAt', 'accountId', 'counts', 'truncated', 'manifest'])
  const truncated = payload.truncated ?? {}
  const sections = Object.keys(payload)
    .filter(name => !metadata.has(name) && payload[name] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map(name => ({
      name,
      itemCount: Array.isArray(payload[name]) ? (payload[name] as unknown[]).length : null,
      truncated: (SECTION_TRUNCATION_KEYS[name] ?? [name]).some(key => truncated[key] === true),
      sha256: sectionSha256(payload[name]),
    }))
  return {
    format: 'modula.account-export-manifest.v1',
    exportFormat: payload.format,
    exportedAt: payload.exportedAt,
    checksumAlgorithm: 'sha256',
    canonicalisation: CANONICALISATION,
    sections,
    excluded: [...ACCOUNT_EXPORT_EXCLUDED],
    readme: README,
  }
}
