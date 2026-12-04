import type {GreenfieldModuleCompatibility} from './compatibility.js'
import type {GreenfieldModuleContributions} from './contributions.js'
import type {GreenfieldModuleDependency} from './dependencies.js'
import type {GreenfieldModuleIntegrity} from './integrity.js'
import type {GreenfieldModuleLifecycleManifest} from './lifecycle.js'
import type {GreenfieldModulePermission} from './permissions.js'
import type {GreenfieldGitHubModuleSource} from './source.js'
import type {GreenfieldModuleBackendDefinition} from './backend.js'
import type {GreenfieldModuleAiDeclaration} from './ai.js'
import type {GreenfieldBrowserExtensionDeclaration} from './browser.js'
import type {ModulaExtensionProduct, ModuleStandard20ManifestExtensions, ModuleStandard20SectionVersions} from '@modula/module-standard'

export const GREENFIELD_MODULE_MANIFEST_VERSION = 1 as const
export const GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION = 2 as const

export type GreenfieldModuleLicenseStatus =
  | 'firstParty'
  | 'verified'
  | 'declared'
  | 'founderOverride'
  | 'unknown'
  | 'denied'

export type GreenfieldModuleTrustLevel =
  | 'firstParty'
  | 'verifiedPublisher'
  | 'reviewedCommunity'
  | 'untrustedManifest'

export type GreenfieldModuleManifestV1 = {
  manifestVersion: typeof GREENFIELD_MODULE_MANIFEST_VERSION
  moduleId: string
  name: string
  description: string
  version: string
  publisher: {
    publisherId: string
    displayName: string
    website?: string
  }
  source: {
    provider: 'github'
    repository: string
    commit: string
    manifestPath: string
    releaseTag?: string
    releaseAssetName?: string
  }
  license: {
    status: GreenfieldModuleLicenseStatus
    spdx?: string
    evidenceIds: string[]
  }
  trust: {
    requestedLevel: GreenfieldModuleTrustLevel
  }
  compatibility: GreenfieldModuleCompatibility
  permissions: GreenfieldModulePermission[]
  dependencies?: GreenfieldModuleDependency[]
  contributions: GreenfieldModuleContributions
  /**
   * Browser-extension declaration (Standard 2.1). The native in-app browser
   * decodes the projection of this section; the registry validator enforces
   * the §3.1 limits. A module may also declare `browserExtensions`
   * contribution entries (the Forge/review record); the `browser` section is
   * the canonical runtime source the catalogue projection reads.
   */
  browser?: GreenfieldBrowserExtensionDeclaration
  /**
   * Legacy browser-extension aliases (pre-`browser` section): the content
   * ruleset and host permissions as the old catalogue projection read them.
   * When both the `browser` section and a legacy field are present they must
   * agree (validator enforces); the projection reads the `browser` section
   * first and falls back to these.
   */
  declarativeNetRequest?: unknown[]
  hostPermissions?: string[]
  lifecycle?: GreenfieldModuleLifecycleManifest
  backend?: GreenfieldModuleBackendDefinition
  ai?: GreenfieldModuleAiDeclaration
  integrity: GreenfieldModuleIntegrity
  extensions?: Record<string, unknown>
}

export type GreenfieldModuleManifestV2 = Omit<GreenfieldModuleManifestV1, 'manifestVersion'> &
  ModuleStandard20ManifestExtensions & {
    manifestVersion: typeof GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION
    standardVersion: '2.0.0' | '2.1.0'
    sectionVersions: ModuleStandard20SectionVersions
    extensionProduct?: ModulaExtensionProduct
  }

export type GreenfieldModuleManifest = GreenfieldModuleManifestV1 | GreenfieldModuleManifestV2
export type {GreenfieldGitHubModuleSource}
