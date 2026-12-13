export {
  adaptLegacyProductDocument,
  adaptLegacyToMpsShape,
  detectManifestFormat,
  LEGACY_MANIFEST_FILENAMES,
  toMpsEventType,
} from './adapters.js'
export {ingestProductManifest, parseModulaProductJson, validateModulaProduct} from './ingest.js'
export type {IngestResult, NormalizedMpsProduct} from './ingest.js'
export type {
  GreenfieldModuleMonetisation,
  GreenfieldMonetisationAdFormat,
  GreenfieldMonetisationAdSlot,
  GreenfieldMonetisationMode,
  GreenfieldMonetisationPremium,
} from '@modula/greenfield-module-manifest'
export {projectGreenfieldProduct} from './mapping.js'
export type {GreenfieldProductProjection} from './mapping.js'
export {
  developerKindFromMps,
  greenfieldBackendModeFromMps,
  isMpsProductKind,
  MPS_PRODUCT_KINDS,
  registryKindFromDeclared,
} from './kinds.js'
export type {MpsProductKind, RegistryProductKind} from './kinds.js'
export {validateMpsFrontendArtifact} from './frontend.js'
export {THEME_API, THEME_MAXIMUM_BYTES, THEME_SCHEMA, themeContrast, themeLuminance, validateThemeArtifact} from './theme.js'
export type {ModulaThemeArtifact, ModulaThemeTokens, ThemeValidation} from './theme.js'
export type {MpsFrontendArtifact, MpsFrontendArtifactMetadata, MpsFrontendValidation} from './frontend.js'
