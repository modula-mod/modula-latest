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
export {
  isPlainJavaScript,
  REACT_NATIVE_BUNDLE_MEDIA_TYPE,
  REACT_NATIVE_BUNDLE_MEDIA_TYPES,
  REACT_NATIVE_CONTRACT_VERSION,
  REACT_NATIVE_FRONTEND_MODE,
  REACT_NATIVE_MAX_BUNDLE_BYTES,
  REACT_NATIVE_PLACEMENTS,
  REACT_NATIVE_PLATFORMS,
  REACT_NATIVE_ROOT_COMPONENT,
  REACT_NATIVE_RUNTIME_VERSIONS,
  REACT_NATIVE_SETTINGS_LIMITS,
  REACT_NATIVE_WEB_BUNDLE_MEDIA_TYPE,
  validateReactNativeFrontend,
  verifyReactNativeBundleBytes,
} from './react-native.js'
export type {ReactNativeFrontend, ReactNativePlacement, ReactNativePlatform, ReactNativePlatformBundle} from './react-native.js'
