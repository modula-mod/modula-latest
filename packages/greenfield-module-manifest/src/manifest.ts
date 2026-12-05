import type {GreenfieldModuleCompatibility} from './compatibility.js'
import type {GreenfieldModuleContributions} from './contributions.js'
import type {GreenfieldModuleDependency} from './dependencies.js'
import type {GreenfieldModuleIntegrity} from './integrity.js'
import type {GreenfieldModuleLifecycleManifest} from './lifecycle.js'
import type {GreenfieldModulePermission} from './permissions.js'
import type {GreenfieldGitHubModuleSource} from './source.js'
import type {GreenfieldModuleBackendDefinition} from './backend.js'
import type {GreenfieldModuleAiDeclaration} from './ai.js'
import type {GreenfieldModuleMonetisation} from './monetisation.js'
import type {GreenfieldBrowserExtensionDeclaration} from './browser.js'
import type {GreenfieldModuleOpening, GreenfieldModuleOnboardingSection} from './opening.js'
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
   * Opening experience (v1 grouped serialisation): the eleven opening
   * elements as named blocks. The Standard 2 form is the typed
   * `onboarding.items[]`; when a manifest carries both, the two must
   * describe the same elements (validator enforces). Media in these blocks
   * is package-relative + SHA-256 only — never a remote URL.
   */
  opening?: GreenfieldModuleOpening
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
  /**
   * Monetisation declaration (Monetisation Programme §2.1, Phase M1).
   * Optional and opt-in: absent means `free` (today's behaviour,
   * unchanged). A contribution that declares `ads` or `premium` may show
   * ads or gate content only as declared; the validator enforces the
   * field rules and the registry stores the declared mode.
   */
  monetisation?: GreenfieldModuleMonetisation
  integrity: GreenfieldModuleIntegrity
  extensions?: Record<string, unknown>
}

export type GreenfieldModuleManifestV2 = Omit<GreenfieldModuleManifestV1, 'manifestVersion'> &
  Omit<ModuleStandard20ManifestExtensions, 'onboarding'> & {
    manifestVersion: typeof GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION
    standardVersion: '2.0.0' | '2.1.0'
    sectionVersions: ModuleStandard20SectionVersions
    extensionProduct?: ModulaExtensionProduct
    /**
     * Typed opening experience (Standard 2.1.0): the same eleven elements
     * as the v1 `opening` blocks, as `onboarding.items[]` — one item per
     * element, `{kind, ...block}`. `onboarding.version` and
     * `sectionVersions.onboarding` must both be 2.1.0 when typed items are
     * present (validator rule 10); 2.0.0 allows untyped legacy items only.
     */
    onboarding?: GreenfieldModuleOnboardingSection
  }

export type GreenfieldModuleManifest = GreenfieldModuleManifestV1 | GreenfieldModuleManifestV2
export type {GreenfieldGitHubModuleSource}
