/**
 * Forge deterministic codegen (Founder Alpha).
 *
 * A Forge draft is JSON data, never code. Codegen is a pure function of the
 * draft + the pinned template: it emits the registry adapter manifest
 * (Greenfield Module Manifest v2), the MPS 1.0 product manifest, the
 * package.json scaffold, and the canonical package bytes whose SHA-256 is
 * the artifact digest the publisher signs. No model call, no network, no
 * randomness, no timestamps in the output: the same draft + the same
 * template pin always produce byte-identical output.
 *
 * Version facts (confirmed in code, not docs):
 * - The live registry validator accepts Standard 2.0.0 / 2.1.0 only
 *   (MODULA_MODULE_STANDARD_VERSION = '2.1.0'). The template in
 *   templates/modula-module/ ships Standard 2.1.0 (Builder Programme
 *   step 1): its manifest is the same shape codegen emits for a fresh
 *   draft, with example (external) publisher, licence, and source values
 *   in place of the first-party ones. Codegen generates the v2 adapter
 *   manifest directly (standardVersion '2.1.0') and uses the template for
 *   the scaffold shape (package.json + src/ layout) and the source-commit
 *   pin. A draft pinned to an older pin is stale and must regenerate
 *   before it can validate or publish (FORGE_TEMPLATE_STALE).
 * - `productUiVersion` is not a field anywhere in this repo or in
 *   modula-product-standard. The MPS product contract carries its version
 *   as productStandard ('1.0-RC') + schema ('modula.product.1.0') and the
 *   frontend artifact carries schemaVersion ('1.0.0'). Validation checks
 *   exactly those fields, and names them in failures.
 * - The 10 MiB generator limit is not enforced anywhere in server code
 *   (only the 50 MiB Distribution 03 limit is, in the GitHub sync path).
 *   Forge enforces both and reports both; the 10 MiB limit binds.
 */
import {createHash} from 'node:crypto'
import {gzipSync} from 'node:zlib'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {
  GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
  classifyPermissionRisk,
  createDefaultModuleSectionVersions,
  isSupportedModulePermission,
  manifestChecksum,
  validateGreenfieldModuleManifest,
  validatePermissionRequest,
  type GreenfieldModuleManifest,
} from '@modula/greenfield-module-manifest'

/** Commit introducing the Standard 2.1.0 template refresh (Builder Programme step 1). */
export const FORGE_TEMPLATE_SOURCE_COMMIT = '09eafbc14f7fda8143e6e38eca01ba3a16f76b24'
/**
 * Template pin. Bump the `vN` prefix whenever the scaffold this file emits
 * changes: a stored draft whose pin differs is stale and must regenerate
 * before it can validate or publish.
 */
export const FORGE_TEMPLATE_PIN = `v2:${FORGE_TEMPLATE_SOURCE_COMMIT}`

export const FORGE_STANDARD_VERSION = '2.1.0' as const
export const FORGE_PUBLISHER_ID = 'modula'
export const FORGE_PUBLISHER_DISPLAY_NAME = 'Modula'
export const FORGE_PUBLISHER_WEBSITE = 'https://modula.digital'
export const FORGE_SOURCE_REPOSITORY = 'modula-mod/modula-latest'
export const FORGE_MANIFEST_PATH = 'module.manifest.json'
export const FORGE_PRODUCT_STANDARD = '1.0-RC'
export const FORGE_PRODUCT_SCHEMA = 'modula.product.1.0'
export const FORGE_FRONTEND_SCHEMA_VERSION = '1.0.0'

/** Generator limit (binds). Distribution 03 allows 50 MiB; the generator allows 10 MiB. */
export const FORGE_PACKAGE_LIMIT_BYTES = 10 * 1024 * 1024
export const FORGE_DISTRIBUTION_LIMIT_BYTES = 50 * 1024 * 1024
export const FORGE_EXPANDED_LIMIT_BYTES = 200 * 1024 * 1024
export const FORGE_FRONTEND_CONTRACT_LIMIT_BYTES = 1 * 1024 * 1024
export const FORGE_RECORD_SCHEMA_LIMIT_BYTES = 256 * 1024

export type ForgeDraftPermission = {permission: string; reason: string}
export type ForgeDraftCollection = {id: string; title: string}
export type ForgeDraftFunction = {
  id: string
  title: string
  executionMode: 'host' | 'server'
  mutating: boolean
  capabilities?: string[]
}

export type ForgeDraftInput = {
  moduleId: string
  version: string
  name: string
  description: string
  permissions: ForgeDraftPermission[]
  collections?: ForgeDraftCollection[]
  functions?: ForgeDraftFunction[]
}

export type ForgeGeneratedModule = {
  manifest: GreenfieldModuleManifest
  productManifest: Record<string, unknown>
  productManifestBytes: Buffer
  productManifestSha256: string
  frontendArtifact: Record<string, unknown>
  frontendBytes: Buffer
  frontendSha256: string
  packageJson: Record<string, unknown>
  /** Canonical package bytes: {manifest, product, package} with the manifest's integrity fields blanked (see below). */
  packageBytes: Buffer
  packageSha256: string
  templatePin: string
  templateSourceCommit: string
}

export class ForgeCodegenError extends Error {
  readonly forgeCode: string
  constructor(forgeCode: string, message: string) {
    super(message)
    this.name = 'ForgeCodegenError'
    this.forgeCode = forgeCode
  }
}

const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/
const MODULE_ID = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/
const LOCAL_ID = /^[a-z][a-z0-9-]*$/
const SHA256 = /^[0-9a-f]{64}$/

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function fail(forgeCode: string, message: string): never {
  throw new ForgeCodegenError(forgeCode, message)
}

/**
 * Strict draft parsing. Anything the templates cannot express fails closed
 * as ungeneratable — codegen never guesses a manifest.
 */
export function parseForgeDraftInput(value: unknown): ForgeDraftInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('FORGE_UNGENERATABLE', 'Draft must be a JSON object')
  }
  const draft = value as Record<string, unknown>
  for (const key of Object.keys(draft)) {
    if (!['moduleId', 'version', 'name', 'description', 'permissions', 'collections', 'functions'].includes(key)) {
      fail('FORGE_UNGENERATABLE', `Unknown draft field: ${key}`)
    }
  }
  const moduleId = draft.moduleId
  if (typeof moduleId !== 'string' || !MODULE_ID.test(moduleId)) {
    fail('FORGE_UNGENERATABLE', 'Draft moduleId must be a lowercase reverse-domain identifier')
  }
  const version = draft.version
  if (typeof version !== 'string' || !SEMVER.test(version)) {
    fail('FORGE_UNGENERATABLE', 'Draft version must be semantic (x.y.z)')
  }
  const name = draft.name
  if (typeof name !== 'string' || name.length < 1 || name.length > 120) {
    fail('FORGE_UNGENERATABLE', 'Draft name must be 1..120 characters')
  }
  const description = draft.description
  if (typeof description !== 'string' || description.length < 1 || description.length > 1000) {
    fail('FORGE_UNGENERATABLE', 'Draft description must be 1..1000 characters')
  }
  if (!Array.isArray(draft.permissions)) {
    fail('FORGE_UNGENERATABLE', 'Draft permissions must be an array')
  }
  const permissions: ForgeDraftPermission[] = draft.permissions.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail('FORGE_UNGENERATABLE', `Draft permissions[${index}] must be an object`)
    }
    const {permission, reason} = entry as Record<string, unknown>
    if (typeof permission !== 'string' || !permission) {
      fail('FORGE_UNGENERATABLE', `Draft permissions[${index}].permission is required`)
    }
    if (typeof reason !== 'string' || reason.trim().length < 4 || reason.length > 300) {
      fail('FORGE_UNGENERATABLE', `Draft permissions[${index}].reason must be 4..300 characters`)
    }
    return {permission, reason}
  })
  const seenPermissions = new Set<string>()
  for (const {permission} of permissions) {
    if (seenPermissions.has(permission)) fail('FORGE_UNGENERATABLE', `Duplicate permission: ${permission}`)
    seenPermissions.add(permission)
  }
  let collections: ForgeDraftCollection[] | undefined
  if (draft.collections !== undefined) {
    if (!Array.isArray(draft.collections)) fail('FORGE_UNGENERATABLE', 'Draft collections must be an array')
    collections = draft.collections.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft collections[${index}] must be an object`)
      }
      const {id, title} = entry as Record<string, unknown>
      if (typeof id !== 'string' || !LOCAL_ID.test(id)) {
        fail('FORGE_UNGENERATABLE', `Draft collections[${index}].id must be a local lowercase identifier`)
      }
      if (typeof title !== 'string' || title.length < 1 || title.length > 120) {
        fail('FORGE_UNGENERATABLE', `Draft collections[${index}].title must be 1..120 characters`)
      }
      return {id, title}
    })
    const seen = new Set<string>()
    for (const {id} of collections) {
      if (seen.has(id)) fail('FORGE_UNGENERATABLE', `Duplicate collection: ${id}`)
      seen.add(id)
    }
  }
  let functions: ForgeDraftFunction[] | undefined
  if (draft.functions !== undefined) {
    if (!Array.isArray(draft.functions)) fail('FORGE_UNGENERATABLE', 'Draft functions must be an array')
    functions = draft.functions.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('FORGE_UNGENERATABLE', `Draft functions[${index}] must be an object`)
      }
      const record = entry as Record<string, unknown>
      if (typeof record.id !== 'string' || !LOCAL_ID.test(record.id)) {
        fail('FORGE_UNGENERATABLE', `Draft functions[${index}].id must be a local lowercase identifier`)
      }
      if (typeof record.title !== 'string' || record.title.length < 1 || record.title.length > 120) {
        fail('FORGE_UNGENERATABLE', `Draft functions[${index}].title must be 1..120 characters`)
      }
      if (record.executionMode !== 'host' && record.executionMode !== 'server') {
        fail(
          'FORGE_UNGENERATABLE',
          `Draft functions[${index}].executionMode must be 'host' or 'server' (remote is disabled by default, community is unsupported)`,
        )
      }
      if (typeof record.mutating !== 'boolean') {
        fail('FORGE_UNGENERATABLE', `Draft functions[${index}].mutating must be a boolean`)
      }
      if (record.capabilities !== undefined) {
        if (!Array.isArray(record.capabilities) || record.capabilities.some(cap => typeof cap !== 'string')) {
          fail('FORGE_UNGENERATABLE', `Draft functions[${index}].capabilities must be an array of permission strings`)
        }
      }
      return {
        id: record.id as string,
        title: record.title as string,
        executionMode: record.executionMode as 'host' | 'server',
        mutating: record.mutating as boolean,
        capabilities: record.capabilities as string[] | undefined,
      }
    })
    const seen = new Set<string>()
    for (const {id} of functions) {
      if (seen.has(id)) fail('FORGE_UNGENERATABLE', `Duplicate function: ${id}`)
      seen.add(id)
    }
  }
  return {moduleId, version, name, description, permissions, collections, functions}
}

function recordSchemaFor(collection: ForgeDraftCollection): Record<string, unknown> {
  return {
    type: 'object',
    required: ['id', 'title'],
    properties: {
      id: {type: 'string'},
      title: {type: 'string'},
    },
  }
}

/**
 * Deterministic codegen. Same draft + same template pin -> byte-identical
 * package. The package digest is computed over the manifest with BOTH
 * integrity fields blanked (manifestSha256 + releaseSha256); the stored
 * manifest then records releaseSha256 = package digest and a manifestSha256
 * computed over that final manifest. Anyone can reproduce the package
 * digest from the stored manifest by blanking those two fields first —
 * the same blanking rule the signing digest uses for manifestSha256.
 */
export function generateForgeModule(
  input: ForgeDraftInput,
  opts: {templatePin?: string; templateSourceCommit?: string} = {},
): ForgeGeneratedModule {
  const templatePin = opts.templatePin ?? FORGE_TEMPLATE_PIN
  const templateSourceCommit = opts.templateSourceCommit ?? FORGE_TEMPLATE_SOURCE_COMMIT
  const {moduleId, version, name, description} = input
  const releaseTag = `${moduleId}-v${version}`

  const frontendArtifact: Record<string, unknown> = {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/frontend.schema.json',
    productId: moduleId,
    releaseVersion: version,
    schemaVersion: FORGE_FRONTEND_SCHEMA_VERSION,
    entryView: 'home',
    views: [{id: 'home', route: `/module/${moduleId}`, title: name}],
    actions: [],
  }
  const frontendBytes = Buffer.from(`${canonicalJsonStringify(frontendArtifact)}\n`, 'utf8')
  const frontendSha256 = sha256Hex(frontendBytes)

  const productManifest: Record<string, unknown> = {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/product.schema.json',
    schema: FORGE_PRODUCT_SCHEMA,
    productStandard: FORGE_PRODUCT_STANDARD,
    identity: {id: moduleId, kind: 'module', version, displayName: {default: name}, slug: moduleId.split('.').at(-1), description},
    publisher: {id: FORGE_PUBLISHER_ID, displayName: FORGE_PUBLISHER_DISPLAY_NAME, website: FORGE_PUBLISHER_WEBSITE},
    source: {provider: 'github', repository: FORGE_SOURCE_REPOSITORY, commit: templateSourceCommit, manifestPath: 'modula.product.json'},
    licence: {spdx: 'MIT', evidence: ['LICENSE'], declaredByPublisher: true},
    release: {channel: 'development', builder: 'forge-codegen', provenance: {frontendSha256}},
    security: {baseline: 'mps-1.0', rawUserBearerForwarding: 'forbidden', crossProductDatabaseAccess: 'forbidden', arbitraryRemoteCode: 'forbidden-by-default'},
    compatibility: {productStandard: '^1.0.0-rc', greenfieldProtocol: 'greenfield.v1', host: '>=1.0.0', platforms: ['ios', 'android', 'web']},
    frontend: {
      mode: 'declarative',
      artifact: {path: 'frontend/frontend.manifest.json', mediaType: 'application/vnd.modula.frontend+json', sha256: frontendSha256, schemaVersion: FORGE_FRONTEND_SCHEMA_VERSION, entryView: 'home'},
    },
    permissions: input.permissions.map(({permission, reason}) => ({id: permission, reason, category: 'records', required: true, risk: classifyPermissionRisk(permission)})),
    capabilities: {provides: [], requires: [], requests: [], providerRoles: []},
  }
  const productManifestBytes = Buffer.from(`${canonicalJsonStringify(productManifest)}\n`, 'utf8')
  const productManifestSha256 = sha256Hex(productManifestBytes)

  const packageJson: Record<string, unknown> = {
    name: `@modula-mod/${moduleId.split('.').at(-1)}`,
    version,
    private: true,
    description,
    main: 'src/index.ts',
    license: 'MIT',
    modula: {manifest: './module.manifest.json'},
  }

  const collections = input.collections ?? []
  const manifest = {
    manifestVersion: GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
    moduleId,
    name,
    description,
    version,
    standardVersion: FORGE_STANDARD_VERSION,
    sectionVersions: createDefaultModuleSectionVersions(),
    publisher: {publisherId: FORGE_PUBLISHER_ID, displayName: FORGE_PUBLISHER_DISPLAY_NAME, website: FORGE_PUBLISHER_WEBSITE},
    source: {provider: 'github', repository: FORGE_SOURCE_REPOSITORY, commit: templateSourceCommit, manifestPath: FORGE_MANIFEST_PATH, releaseTag, releaseAssetName: `${moduleId}-${version}.tgz`},
    license: {status: 'firstParty', evidenceIds: ['forge-generated-first-party']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {minimumGreenfieldVersion: '0.1.0', minimumModulaHostVersion: '0.1.0', protocolVersions: ['greenfield.v1'], platforms: ['server', 'web', 'ios', 'android']},
    permissions: input.permissions.map(({permission, reason}) => ({permission, reason, risk: classifyPermissionRisk(permission)})),
    dependencies: [],
    contributions: {
      routes: [{id: `${moduleId}.route.home`, title: name, path: `/module/${moduleId}`, routeKind: 'module'}],
      ...(collections.length
        ? {
            schemas: collections.map(collection => ({
              id: `${moduleId}.schema.${collection.id}`,
              title: collection.title,
              schemaRef: `${moduleId}.schema.${collection.id}`,
              collection: collection.id,
              defaultVisibility: 'private',
            })),
          }
        : {}),
      ...(input.functions?.length
        ? {
            functions: input.functions.map(fn => ({
              id: `${moduleId}.function.${fn.id}`,
              title: fn.title,
              functionId: fn.id,
              version,
              inputSchema: {type: 'object'},
              outputSchema: {type: 'object'},
              requiredCapabilities: fn.capabilities ?? [],
              executionMode: fn.executionMode,
              mutating: fn.mutating,
              executionRequired: true,
            })),
          }
        : {}),
    },
    dependencyGraph: {version: '2.0.0', requires: [], optional: [], recommended: [], conflicts: [], replaces: [], provides: []},
    capabilityDiscovery: {version: '2.0.0'},
    serviceRegistry: {version: '2.0.0', items: []},
    apiRegistry: {version: '2.0.0', items: []},
    hookRegistry: {version: '2.0.0', items: []},
    permissionModel: {version: '2.0.0', categories: {}},
    jobRegistry: {version: '2.0.0', items: []},
    storageModel: {version: '2.0.0', items: []},
    widgetRegistry: {version: '2.0.0', items: []},
    navigationRegistry: {version: '2.0.0', items: []},
    uiContributions: {version: '2.0.0', items: []},
    eventBus: {version: '2.0.0', items: []},
    extensionProduct: {
      version,
      kind: 'module',
      targets: [],
      extensionPoints: [],
      contributions: [],
      retention: {defaultMode: 'KEEP_DATA', supportsUserChoice: true},
      graphPolicy: {maxDepth: 16, maxNodes: 256},
    },
    integrity: {manifestSha256: '', releaseSha256: ''},
  } as unknown as GreenfieldModuleManifest

  // Package bytes first (both integrity fields blank), then bind the digests.
  const packageBytes = Buffer.from(
    canonicalJsonStringify({manifest, product: productManifest, package: packageJson}),
    'utf8',
  )
  const packageSha256 = sha256Hex(packageBytes)
  manifest.integrity.releaseSha256 = packageSha256
  manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})

  return {
    manifest,
    productManifest,
    productManifestBytes,
    productManifestSha256,
    frontendArtifact,
    frontendBytes,
    frontendSha256,
    packageJson,
    packageBytes,
    packageSha256,
    templatePin,
    templateSourceCommit,
  }
}

/** Reproduce the package bytes from a stored manifest (integrity blanked first). */
export function packageBytesForStoredManifest(
  manifest: GreenfieldModuleManifest,
  productManifest: Record<string, unknown>,
  packageJson: Record<string, unknown>,
): Buffer {
  const blanked = {...manifest, integrity: {...manifest.integrity, manifestSha256: '', releaseSha256: ''}}
  return Buffer.from(canonicalJsonStringify({manifest: blanked, product: productManifest, package: packageJson}), 'utf8')
}

export type ForgeValidationCheck = {
  id: string
  name: string
  passed: boolean
  failures: string[]
}

export type ForgeValidationResult = {
  passed: boolean
  checks: ForgeValidationCheck[]
  packageSha256: string
}

/**
 * Validation (§3.3), in order. All must pass before submit-for-review.
 * Pure except for the re-generation determinism check, which re-runs
 * generateForgeModule on the same input.
 */
export function validateGeneratedModule(input: ForgeDraftInput, generated: ForgeGeneratedModule): ForgeValidationResult {
  const checks: ForgeValidationCheck[] = []
  const check = (id: string, name: string, failures: string[]) => {
    checks.push({id, name, passed: failures.length === 0, failures})
  }

  // 1. MP02 contract — the live manifest validator, plus the Forge policy
  // the validator does not enforce: no remote/community function modes,
  // no network access in a generated module.
  {
    const failures: string[] = []
    const result = validateGreenfieldModuleManifest(generated.manifest)
    for (const issue of result.issues) failures.push(`${issue.code} at ${issue.path}: ${issue.message}`)
    for (const fn of generated.manifest.contributions?.functions ?? []) {
      if ('executionMode' in fn && (fn.executionMode === 'remote' || fn.executionMode === 'community')) {
        failures.push(`MP02 function mode '${fn.executionMode}' is not allowed in a generated module (remote is disabled by default, community is unsupported)`)
      }
    }
    for (const {permission} of input.permissions) {
      if (permission.startsWith('network:')) {
        failures.push(`MP02 network permission '${permission}' is not allowed in a generated module (no network access in Forge v1)`)
      }
    }
    check('mp02-contract', 'MP02 contract', failures)
  }

  // 2. Module standard — the pinned live contract, Standard 2.1.0, plus
  // the MPS 1.0 product contract. `productUiVersion` is not a field
  // anywhere in this repo: the product version is productStandard +
  // schema, and the frontend contract version is the artifact's
  // schemaVersion. A missing or unknown value in any of them fails here.
  {
    const failures: string[] = []
    const manifest = generated.manifest as unknown as Record<string, unknown>
    if (manifest.manifestVersion !== GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION) {
      failures.push(`manifestVersion must be 2, got ${String(manifest.manifestVersion)}`)
    }
    if (manifest.standardVersion !== FORGE_STANDARD_VERSION) {
      failures.push(`standardVersion must be ${FORGE_STANDARD_VERSION}, got ${String(manifest.standardVersion)}`)
    }
    if (!manifest.sectionVersions || typeof manifest.sectionVersions !== 'object') {
      failures.push('sectionVersions is required for a Standard 2 manifest')
    }
    const product = generated.productManifest
    if (product.productStandard !== FORGE_PRODUCT_STANDARD) {
      failures.push(`productStandard must be ${FORGE_PRODUCT_STANDARD}, got ${String(product.productStandard)}`)
    }
    if (product.schema !== FORGE_PRODUCT_SCHEMA) {
      failures.push(`product schema must be ${FORGE_PRODUCT_SCHEMA}, got ${String(product.schema)}`)
    }
    const artifact = (product.frontend as {artifact?: {schemaVersion?: unknown} | undefined} | undefined)?.artifact
    if (artifact?.schemaVersion !== FORGE_FRONTEND_SCHEMA_VERSION) {
      failures.push(`frontend artifact schemaVersion must be ${FORGE_FRONTEND_SCHEMA_VERSION}, got ${String(artifact?.schemaVersion)}`)
    }
    check('module-standard', 'Module Standard 2.1.0 + MPS 1.0 product contract', failures)
  }

  // 3. Permission scheme — every declared permission must exist in the
  // catalogue scheme, validated as community-safe even though the publisher
  // is first-party (the strictest posture; DIMON, restricted system
  // permissions and network access are all refused here).
  {
    const failures: string[] = []
    for (const {permission, reason} of input.permissions) {
      if (!isSupportedModulePermission(permission)) {
        failures.push(`Unknown module permission: ${permission}`)
        continue
      }
      for (const error of validatePermissionRequest({permission, reason}, {firstParty: false, community: true})) {
        failures.push(error)
      }
      if (permission.startsWith('network:')) failures.push(`Network permission not allowed in a generated module: ${permission}`)
      if (permission.startsWith('dimon:')) failures.push(`Reserved DIMON permission not allowed in a generated module: ${permission}`)
    }
    check('permission-scheme', 'Permission scheme', failures)
  }

  // 4. Size — both limits reported; the 10 MiB generator limit binds.
  {
    const failures: string[] = []
    const bytes = generated.packageBytes.length
    const gzipped = gzipSync(generated.packageBytes).length
    if (bytes > FORGE_PACKAGE_LIMIT_BYTES) {
      failures.push(`Package is ${bytes} bytes, over the 10 MiB generator limit (Distribution 03 allows ${FORGE_DISTRIBUTION_LIMIT_BYTES})`)
    }
    if (gzipped > FORGE_PACKAGE_LIMIT_BYTES) {
      failures.push(`Compressed package is ${gzipped} bytes, over the 10 MiB generator limit`)
    }
    if (bytes > FORGE_DISTRIBUTION_LIMIT_BYTES) {
      failures.push(`Package is ${bytes} bytes, over the 50 MiB Distribution 03 limit`)
    }
    if (bytes > FORGE_EXPANDED_LIMIT_BYTES) {
      failures.push(`Package is ${bytes} bytes, over the 200 MiB expanded-archive limit`)
    }
    if (generated.frontendBytes.length > FORGE_FRONTEND_CONTRACT_LIMIT_BYTES) {
      failures.push(`Frontend contract is ${generated.frontendBytes.length} bytes, over the 1 MiB limit`)
    }
    for (const collection of input.collections ?? []) {
      const schemaBytes = Buffer.byteLength(canonicalJsonStringify(recordSchemaFor(collection)), 'utf8')
      if (schemaBytes > FORGE_RECORD_SCHEMA_LIMIT_BYTES) {
        failures.push(`Record schema for collection '${collection.id}' is ${schemaBytes} bytes, over the 256 KiB limit`)
      }
    }
    check('size-limits', 'Size limits (10 MiB generator binds; 50 MiB Distribution 03)', failures)
  }

  // 5. Generated-module tests, per draft: manifest parses, declared
  // permissions resolve, package hash is stable across two generations.
  {
    const failures: string[] = []
    const parsed = validateGreenfieldModuleManifest(generated.manifest)
    if (!parsed.valid) failures.push(`Generated manifest does not parse: ${parsed.issues.map(issue => issue.code).join(', ')}`)
    for (const {permission} of input.permissions) {
      if (!isSupportedModulePermission(permission)) failures.push(`Declared permission does not resolve: ${permission}`)
    }
    const again = generateForgeModule(input, {templatePin: generated.templatePin, templateSourceCommit: generated.templateSourceCommit})
    if (again.packageSha256 !== generated.packageSha256) {
      failures.push(`Package hash is not stable across generations (${generated.packageSha256} vs ${again.packageSha256})`)
    }
    if (!SHA256.test(generated.packageSha256)) failures.push('Package SHA-256 is malformed')
    check('generated-module-tests', 'Generated-module tests (parse, resolve, determinism)', failures)
  }

  // 6. Signature readiness — the hash exists and the statement inputs are
  // well-formed. No signature is created or required at this stage.
  {
    const failures: string[] = []
    if (!SHA256.test(generated.packageSha256)) failures.push('Package SHA-256 is malformed')
    if (!/^[0-9a-f]{40}$/.test(generated.templateSourceCommit)) failures.push('Template source commit is not a 40-character commit')
    if (!SHA256.test(generated.productManifestSha256)) failures.push('Product manifest SHA-256 is malformed')
    if (!SHA256.test(generated.frontendSha256)) failures.push('Frontend artifact SHA-256 is malformed')
    check('signature-readiness', 'Signature readiness (statement inputs well-formed; unsigned)', failures)
  }

  return {passed: checks.every(c => c.passed), checks, packageSha256: generated.packageSha256}
}
