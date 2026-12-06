import type {GreenfieldModuleManifest} from '@modula/greenfield-module-manifest'

export type LicenseEvidenceSummary = {
  status: string
  approved: boolean
  evidenceSummary: string[]
}

/**
 * A licence read off a release manifest, whatever shape it arrives in.
 * Module manifests carry `license: {status, evidenceIds, spdx?}` (Standard 2);
 * MPS / kind-aware manifests carry `licence: {spdx, evidence?, declaredByPublisher?}`
 * (British spelling, object, no `.status`) — the game manifest is MPS-shaped.
 * Kind-aware panel/extension manifests carry no licence block at all: their
 * licence lives in the MPS product manifest, and the release itself is a
 * signed first-party Forge item, so a missing block is not a refusal here.
 * (A module manifest without a licence block cannot publish — the module
 * validator requires it — so the `none` case only ever arises for kinds
 * that do not carry a module licence block by design.)
 */
export type NormalizedModuleLicense = {
  /** Module-style approval status when the manifest declares one. */
  status: string | null
  /** SPDX identifier from either the module `license` or the MPS `licence`. */
  spdx: string | null
  evidenceIds: string[]
  approved: boolean
  /** Which shape supplied the licence. */
  source: 'module' | 'mps' | 'none'
}

const APPROVED_MODULE_LICENSE_STATUSES = ['firstParty', 'verified', 'founderOverride']

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

export function normalizeModuleLicense(manifest: {license?: unknown; licence?: unknown}): NormalizedModuleLicense {
  const license = asRecord(manifest.license)
  if (license) {
    const status = typeof license.status === 'string' ? license.status : null
    const spdx = typeof license.spdx === 'string' ? license.spdx : null
    return {
      status,
      spdx,
      evidenceIds: stringArray(license.evidenceIds),
      approved: status !== null && APPROVED_MODULE_LICENSE_STATUSES.includes(status),
      source: 'module',
    }
  }
  const licence = asRecord(manifest.licence)
  if (licence) {
    const spdx = typeof licence.spdx === 'string' ? licence.spdx : null
    // An MPS licence is a declared SPDX identifier from the publisher; there
    // is no module-style approval status to consult, so a declared SPDX id
    // is the approval signal.
    return {
      status: null,
      spdx,
      evidenceIds: stringArray(licence.evidence),
      approved: spdx !== null && spdx.length > 0,
      source: 'mps',
    }
  }
  return {status: null, spdx: null, evidenceIds: [], approved: true, source: 'none'}
}

export class GreenfieldModuleLicenseService {
  summarize(manifest: GreenfieldModuleManifest): LicenseEvidenceSummary {
    const normalized = normalizeModuleLicense(manifest)
    const evidenceSummary = normalized.evidenceIds.map(id => {
      if (id.includes('first-party')) return 'Modula first-party ownership policy'
      if (id.includes('founder')) return 'Founder override evidence'
      return `Evidence ${id}`
    })
    return {
      status: normalized.status ?? (normalized.source === 'mps' ? 'mps' : 'unknown'),
      approved: normalized.approved,
      evidenceSummary,
    }
  }
}
