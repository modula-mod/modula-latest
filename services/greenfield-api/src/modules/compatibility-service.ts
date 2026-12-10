import {compareSemver, satisfiesSemverRange, type GreenfieldModuleManifest} from '@modula/greenfield-module-manifest'
import type {AppConfig} from '../config/index.js'
import {normalizeModuleLicense} from './license-service.js'
import {GREENFIELD_PROTOCOL_VERSION, GREENFIELD_VERSION, MODULA_HOST_VERSION, type GreenfieldModuleReleaseRecord} from './module-domain.js'

export type GreenfieldModuleIncompatibilityReason =
  | 'GREENFIELD_VERSION_TOO_OLD'
  | 'HOST_VERSION_TOO_OLD'
  | 'HOST_VERSION_TOO_NEW'
  | 'PROTOCOL_UNSUPPORTED'
  | 'PLATFORM_UNSUPPORTED'
  | 'RELEASE_NOT_PUBLISHED'
  | 'RELEASE_QUARANTINED'
  | 'RELEASE_REVOKED'
  | 'PUBLISHER_SUSPENDED'
  | 'LICENSE_NOT_APPROVED'
  | 'DEPENDENCY_UNAVAILABLE'
  | 'PERMISSION_RESTRICTED'

export type CompatibilityContext = {
  platform: 'ios' | 'android' | 'web' | 'desktop' | 'server'
  hostVersion?: string | null
  trustPolicy?: 'firstPartyOnly' | 'reviewed'
  requiredCapabilities?: string[]
  unavailableDependencies?: boolean
  publisherStatus?: string
}

export class GreenfieldModuleCompatibilityService {
  constructor(private readonly config?: AppConfig) {}

  evaluate(release: GreenfieldModuleReleaseRecord, context: CompatibilityContext): {compatible: boolean; reasons: GreenfieldModuleIncompatibilityReason[]} {
    const manifest = release.manifest
    const reasons: GreenfieldModuleIncompatibilityReason[] = []
    if (release.releaseState !== 'published') reasons.push('RELEASE_NOT_PUBLISHED')
    if (release.releaseState === 'quarantined') reasons.push('RELEASE_QUARANTINED')
    if (release.releaseState === 'revoked') reasons.push('RELEASE_REVOKED')
    if (context.publisherStatus === 'suspended' || context.publisherStatus === 'revoked') reasons.push('PUBLISHER_SUSPENDED')
    if (!this.licenseApproved(manifest)) reasons.push('LICENSE_NOT_APPROVED')
    if (!this.greenfieldVersionAllowed(manifest)) reasons.push('GREENFIELD_VERSION_TOO_OLD')
    if (!this.hostMinimumAllowed(manifest, context.hostVersion)) reasons.push('HOST_VERSION_TOO_OLD')
    if (!this.hostMaximumAllowed(manifest, context.hostVersion)) reasons.push('HOST_VERSION_TOO_NEW')
    // Kind-aware manifests may carry no `compatibility` block at all (panel /
    // extension), or the MPS shape (game) with `greenfieldProtocol` + `platforms`
    // instead of `protocolVersions`. A missing section declares no constraint,
    // so it is skipped — not a crash and not a refusal.
    const compatibility = manifest.compatibility as
      | {protocolVersions?: unknown; platforms?: unknown; greenfieldProtocol?: unknown}
      | undefined
    const protocolVersions = Array.isArray(compatibility?.protocolVersions) ? compatibility.protocolVersions : null
    if (protocolVersions) {
      if (!protocolVersions.includes(GREENFIELD_PROTOCOL_VERSION)) reasons.push('PROTOCOL_UNSUPPORTED')
    } else if (typeof compatibility?.greenfieldProtocol === 'string') {
      if (compatibility.greenfieldProtocol !== GREENFIELD_PROTOCOL_VERSION) reasons.push('PROTOCOL_UNSUPPORTED')
    }
    const platforms = Array.isArray(compatibility?.platforms) ? (compatibility.platforms as unknown[]) : null
    if (platforms && !platforms.includes(context.platform)) reasons.push('PLATFORM_UNSUPPORTED')
    if (context.unavailableDependencies) reasons.push('DEPENDENCY_UNAVAILABLE')
    if (context.trustPolicy === 'firstPartyOnly' && manifest.trust?.requestedLevel !== 'firstParty') reasons.push('PERMISSION_RESTRICTED')
    if (this.config && !this.config.moduleRemoteFunctionsEnabled && manifest.lifecycle?.executionMode === 'remoteHttp') {
      reasons.push('PERMISSION_RESTRICTED')
    }
    return {compatible: reasons.length === 0, reasons: Array.from(new Set(reasons))}
  }

  private licenseApproved(manifest: GreenfieldModuleManifest): boolean {
    // D2: accepts the module `license.status` and the MPS `licence: {spdx}`
    // shape, and tolerates a manifest with no licence block at all.
    return normalizeModuleLicense(manifest).approved
  }

  private greenfieldVersionAllowed(manifest: GreenfieldModuleManifest): boolean {
    const minimum = manifest.compatibility?.minimumGreenfieldVersion
    if (!minimum) return true
    return compareSemver(GREENFIELD_VERSION, minimum) >= 0
  }

  private hostMinimumAllowed(manifest: GreenfieldModuleManifest, hostVersion?: string | null): boolean {
    const minimum = manifest.compatibility?.minimumModulaHostVersion
    if (!minimum) return true
    return compareSemver(hostVersion ?? MODULA_HOST_VERSION, minimum) >= 0
  }

  private hostMaximumAllowed(manifest: GreenfieldModuleManifest, hostVersion?: string | null): boolean {
    const maximum = manifest.compatibility?.maximumModulaHostVersion
    return maximum
      ? satisfiesSemverRange(hostVersion ?? MODULA_HOST_VERSION, `<=${maximum}`)
      : true
  }
}
