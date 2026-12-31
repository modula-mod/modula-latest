/**
 * Forge universal codegen — shared constants and pure helpers.
 *
 * Everything in this file is deterministic and free of imports from the
 * per-type generators, so the per-type files can import it without a
 * runtime cycle (codegen.ts imports the per-type generators; the
 * per-type generators import only this file plus type-only imports).
 */
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {gunzipSync, gzipSync} from 'node:zlib'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {manifestChecksum} from '@modula/greenfield-module-manifest'

/** Commit introducing the Standard 2.1.0 template refresh (Builder Programme step 1). */
export const FORGE_TEMPLATE_SOURCE_COMMIT = '09eafbc14f7fda8143e6e38eca01ba3a16f76b24'
/**
 * Template pin. Bump the `vN` prefix whenever the scaffold this file emits
 * changes: a stored draft whose pin differs is stale and must regenerate
 * before it can validate or publish.
 * v6: Forge emits every contribution type (module, panel, game, plugin,
 * extension) behind one dispatcher, with the shared draft envelope
 * (contributionType / template / family / bindings / links), the module
 * templates (basic | records | dashboard | document | intelligence), and
 * the family-links validation check. A v5 module draft with no new
 * fields generates byte-identical output under v6 (proven by test, not
 * asserted): the pin version bump stales v5 drafts once by design, and
 * regenerating them is a byte-wise no-op.
 * v7: the merged pin. Two changes claimed v6 independently and both are
 * in: the universal generator (above) and the Monetisation Programme
 * declaration (emitted into the adapter manifest and the MPS product
 * manifest, proven by the monetisation agreement check, with the
 * third-party ad SDK scan) together with the P9 effects contribution
 * group. The merged scaffold differs from both v6 lineages, so the pin
 * bumps again: v6 drafts of either lineage stale once and regenerate.
 * v8: generator overhaul. A module draft may declare surfaces
 * (profileTabs / widgets / boardSurfaces / composerPanels, the live
 * Standard 2.1.0 contribution groups it could never reach before), and
 * the generated panel source is fixed where it was wrong: the calculator
 * no longer evaluates through Function(), the converter covers every
 * unit the draft parser allows (temperature included, whose keys never
 * matched), the timer honours its stopwatch, scratchpad fields are
 * controlled and actually saved, and every panel carries accessibility
 * roles, labels, empty states and 44pt targets. Panel bytes change, so
 * v7 drafts stale once and regenerate; a module draft with no surfaces
 * generates the bytes it always had.
 * v8: Forge cross-links emit the link form the native route parser
 * actually accepts (find 187). v7 emitted modula://<contribution-id>
 * <route>, whose host matched no parser case, plus a context query the
 * parser drops; v8 emits modula://module/<target>[/<local...>] and
 * leaves context placeholders as declared metadata beside the link.
 * Package bytes and hashes change for every draft with links, so v7
 * drafts stale once and regenerate, re-validate and re-submit.
 */
export const FORGE_TEMPLATE_PIN = `v8:${FORGE_TEMPLATE_SOURCE_COMMIT}`

export const FORGE_STANDARD_VERSION = '2.1.0' as const
export const FORGE_PUBLISHER_ID = 'modula'

/** MPS product-family ids are dotted reverse-domain ids (migration 054:
 * `^[a-z][a-z0-9]*(\.[a-z0-9]+(-[a-z0-9]+)*)+$`). Forge family ids are
 * short slugs ('crm'), so the product manifest projects them: an already
 * dotted id passes through, anything else gains the publisher namespace.
 * The draft and the module manifest keep the short id. */
export const MPS_FAMILY_ID_PATTERN = /^[a-z][a-z0-9]*(\.[a-z0-9]+(-[a-z0-9]+)*)+$/
export function mpsFamilyId(familyId: string): string {
  return MPS_FAMILY_ID_PATTERN.test(familyId) ? familyId : `digital.modula.${familyId}`
}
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
/** Compressed game-artifact limit (the Gubic contract). */
export const FORGE_GAME_ARTIFACT_LIMIT_BYTES = 50 * 1024 * 1024

export const FORGE_CONTRIBUTION_TYPES = ['module', 'panel', 'game', 'plugin', 'extension', 'tool'] as const
export type ForgeContributionType = (typeof FORGE_CONTRIBUTION_TYPES)[number]

export const FORGE_MODULE_TEMPLATES = ['basic', 'records', 'dashboard', 'document', 'intelligence'] as const
export const FORGE_PANEL_TEMPLATES = ['scratchpad', 'glance', 'composer', 'utility'] as const
export const FORGE_GAME_TEMPLATES = ['arcade', 'puzzle', 'board', 'runner', 'voxel'] as const
export const FORGE_PLUGIN_TEMPLATES = ['auto-tag', 'audit-trail', 'duplicate-guard', 'digest', 'archive'] as const
export const FORGE_EXTENSION_TEMPLATES = ['notes', 'reader', 'cleaner', 'password', 'dark-mode'] as const
export const FORGE_TOOL_TEMPLATES = ['ai-assistant', 'formatter', 'automation'] as const

export const FORGE_TEMPLATES_BY_TYPE: Record<ForgeContributionType, readonly string[]> = {
  module: FORGE_MODULE_TEMPLATES,
  panel: FORGE_PANEL_TEMPLATES,
  game: FORGE_GAME_TEMPLATES,
  plugin: FORGE_PLUGIN_TEMPLATES,
  extension: FORGE_EXTENSION_TEMPLATES,
  tool: FORGE_TOOL_TEMPLATES,
}

/** The only host surface proven by the hand-built panels (design §1.2). */
export const FORGE_PANEL_SURFACES = ['composer.media-panel'] as const
/** Closed MV3 permission allowlist for standalone extensions (design §1.5). */
export const FORGE_EXTENSION_MV3_PERMISSIONS = ['activeTab', 'storage', 'scripting', 'contextMenus'] as const
/** Closed hook set proven by auto-tag (design §1.4). */
export const FORGE_PLUGIN_HOOKS = [
  'session.created',
  'session.revoked',
  'record.beforeWrite',
  'record.afterWrite',
  'notification.dispatch',
  'moderation.evaluate',
  'media.process',
  'index.update',
] as const
/** Pinned game engines. The engine runtime is vendored, never generated. */
export const FORGE_GAME_ENGINES = {
  phaser: {engine: 'phaser', engineVersion: '4.2.1', vendorPath: 'vendor/phaser-4.2.1.min.js'},
  webgl: {engine: 'webgl', engineVersion: '1.0.0', vendorPath: null},
  html5: {engine: 'html5', engineVersion: '1.0.0', vendorPath: null},
} as const
/** SHA-256 of the pinned vendored Phaser 4.2.1 build (patched one-token
 * `new Function(` removal, per the Wave-2 Snake PHASER-PATCH.txt; the
 * file lives at src/forge/vendor/phaser-4.2.1.min.js). A changed engine
 * version bumps the template pin. Enforced by test: the file's hash
 * must equal this constant. */
export const FORGE_PHASER_421_SHA256 = '676b2a6cad2c1b5630dc2b4e4da54657ca1bfd1d1cea63c2aaf44d7e7cbb8e97'
/** Fixed tetromino set for the puzzle template; fixed tile sets per template. */
export const FORGE_PUZZLE_PIECES = ['I', 'O', 'T', 'S', 'Z', 'J', 'L'] as const
export const FORGE_BOARD_PIECES = ['pawn', 'rook', 'knight', 'bishop', 'queen', 'king', 'checker', 'token'] as const
export const FORGE_RUNNER_OBSTACLES = ['spike', 'pit', 'wall', 'barrier', 'saw'] as const
export const FORGE_RUNNER_POWERUPS = ['shield', 'double-points', 'slow-time', 'magnet'] as const
export const FORGE_VOXEL_BLOCKS = [
  'grass', 'dirt', 'stone', 'sand', 'wood', 'leaves', 'glass', 'brick',
  'water', 'snow', 'planks', 'cobble', 'gold', 'diamond', 'obsidian', 'torch',
] as const
export const FORGE_TOUCH_CONTROLS = ['swipe', 'buttons', 'joystick+tap'] as const
/** Fixed unit table for the converter utility (design §1.2: no free-form units). */
export const FORGE_CONVERTER_UNITS: Record<string, string[]> = {
  length: ['mm', 'cm', 'm', 'km', 'in', 'ft', 'yd', 'mi'],
  mass: ['mg', 'g', 'kg', 't', 'oz', 'lb'],
  temperature: ['celsius', 'fahrenheit', 'kelvin'],
  volume: ['ml', 'l', 'cup', 'pt', 'qt', 'gal'],
  time: ['ms', 's', 'min', 'h', 'day'],
  data: ['b', 'kb', 'mb', 'gb', 'tb'],
}

export class ForgeCodegenError extends Error {
  readonly forgeCode: string
  constructor(forgeCode: string, message: string) {
    super(message)
    this.name = 'ForgeCodegenError'
    this.forgeCode = forgeCode
  }
}

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export function fail(forgeCode: string, message: string): never {
  throw new ForgeCodegenError(forgeCode, message)
}

/** Canonical package bytes: {manifest, product, package} with the
 * manifest's integrity fields blanked (the same blanking rule the
 * signing digest uses for manifestSha256). */
export function canonicalPackageBytes(
  manifest: Record<string, unknown>,
  productManifest: Record<string, unknown>,
  packageJson: Record<string, unknown>,
): Buffer {
  // Manifests with an integrity section (module / panel / plugin /
  // game product manifests) digest with both integrity fields blanked
  // — the same rule the signing digest uses. Manifests without one
  // (the MV3 manifest) digest as-is: no integrity fields are invented.
  if (manifest.integrity && typeof manifest.integrity === 'object') {
    const blanked = {...manifest, integrity: {...(manifest.integrity as Record<string, unknown>), manifestSha256: '', releaseSha256: ''}}
    return Buffer.from(canonicalJsonStringify({manifest: blanked, product: productManifest, package: packageJson}), 'utf8')
  }
  return Buffer.from(canonicalJsonStringify({manifest, product: productManifest, package: packageJson}), 'utf8')
}

/**
 * Bind the integrity digests on a generated manifest: releaseSha256 is
 * the package digest; manifestSha256 is the checksum of the manifest
 * with manifestSha256 itself blanked (and signature fields stripped —
 * the same rule signingManifestDigest uses). Manifests without an
 * integrity section (the MV3 manifest) are returned unchanged: their
 * digests ride in the product manifest's provenance instead.
 */
export function bindManifestIntegrity(manifest: Record<string, unknown>, packageSha256: string): Record<string, unknown> {
  const integrity = manifest.integrity as Record<string, unknown> | undefined
  if (!integrity || typeof integrity !== 'object') return manifest
  const withRelease = {...manifest, integrity: {...integrity, releaseSha256: packageSha256}}
  // Same blanking rule generateForgeModule has always used: manifestSha256
  // is the checksum of the manifest with manifestSha256 itself blanked.
  const manifestSha256 = manifestChecksum({...withRelease, integrity: {...(withRelease.integrity as Record<string, unknown>), manifestSha256: ''}})
  return {...withRelease, integrity: {...(withRelease.integrity as Record<string, unknown>), manifestSha256}}
}

/** Digest of a manifest for signing/verification: the integrity-aware
 * rule when the manifest carries one, else the plain checksum. */
export function contributionManifestDigest(manifest: Record<string, unknown>): string {
  const integrity = manifest.integrity as Record<string, unknown> | undefined
  if (!integrity || typeof integrity !== 'object') return manifestChecksum(manifest)
  const stripped: Record<string, unknown> = {...integrity, manifestSha256: ''}
  delete stripped.signature
  delete stripped.signatureKeyId
  return manifestChecksum({...manifest, integrity: stripped})
}

/**
 * The one Forge link route grammar (find 187), mirroring the native
 * RouteParser's module case: /module/<target> with optional local
 * segments, each segment 1..160 characters of [A-Za-z0-9._~:-] and
 * never . or .., the target a parser-valid id (1..160), the whole
 * route at most 200 characters. No query, fragment, //, trailing
 * slash, percent-encoding or {placeholder} segment can pass that
 * character set, so every accepted route is a route the parser
 * accepts — not merely a path starting with /.
 *
 * A draft route is this full canonical path, not a local suffix: the
 * family check holds it against the routes the target itself emits
 * (/module/<id> and below), and every stored draft and template
 * already writes it that way.
 */
const LINK_SEGMENT = /^[A-Za-z0-9._~:-]+$/
const LINK_TARGET = /^[A-Za-z0-9._:-]+$/
export function isCanonicalForgeLinkRoute(target: string, route: string): boolean {
  if (target.length < 1 || target.length > 160 || target === '.' || target === '..' || !LINK_TARGET.test(target)) return false
  if (route.length > 200) return false
  const base = `/module/${target}`
  if (route === base) return true
  if (!route.startsWith(`${base}/`)) return false
  return route
    .slice(base.length + 1)
    .split('/')
    .every(segment => segment.length >= 1 && segment.length <= 160 && segment !== '.' && segment !== '..' && LINK_SEGMENT.test(segment))
}

/** Deep-link URI emitter (design §2.3). One function owns the scheme:
 * if the host uses a different scheme, only this function changes.
 * The URI is the canonical route under modula://, which the native
 * parser reads as module/<target>[/<local...>] (find 187; the old
 * modula://<contribution-id><route> form matched no parser case and
 * silently did nothing). Context placeholders are deliberately not
 * a parameter: the parser keeps only the q query item, so a context
 * query would be dropped on arrival. They stay declared metadata
 * beside the link in the manifest, explicitly not yet delivered to
 * the host, rather than pretending the query survives. Fails closed
 * on a non-canonical route, so no caller can emit a dead link. */
export function deepLinkFor(target: string, route: string): string {
  if (!isCanonicalForgeLinkRoute(target, route)) {
    fail('FORGE_UNGENERATABLE', `Link route '${route}' is not the canonical /module/${target} path`)
  }
  return `modula://${route.slice(1)}`
}

/**
 * Deterministic tar.gz builder (game distribution artifacts). Fixed
 * file order (caller order), fixed mtime/uid/gid/uname/gname/mode, so
 * the same file set always produces byte-identical output. USTAR, no
 * PAX extensions. Names are capped at 100 bytes (game paths are short
 * by construction); anything longer fails closed.
 */
export function deterministicTarGz(files: Array<{path: string; bytes: Buffer}>): Buffer {
  const blocks: Buffer[] = []
  for (const file of files) {
    const name = Buffer.from(file.path, 'utf8')
    if (name.length > 100) fail('FORGE_UNGENERATABLE', `Game file path too long for the deterministic tar: ${file.path}`)
    const header = Buffer.alloc(512, 0)
    name.copy(header, 0)
    header.write('0000644\0', 100, 'latin1') // mode
    header.write('0000000\0', 108, 'latin1') // uid
    header.write('0000000\0', 116, 'latin1') // gid
    header.write(String(file.bytes.length.toString(8)).padStart(11, '0') + '\0', 124, 'latin1') // size
    header.write('00000000000\0', 136, 'latin1') // mtime = 0
    header.write('        ', 148, 'latin1') // checksum placeholder (spaces)
    header.write('0', 156, 'latin1') // typeflag: regular file
    header.write('ustar\0', 257, 'latin1')
    header.write('00', 263, 'latin1')
    let sum = 0
    for (const byte of header) sum += byte
    header.write(String(sum.toString(8)).padStart(6, '0') + '\0 ', 148, 'latin1')
    blocks.push(header)
    blocks.push(file.bytes)
    const remainder = file.bytes.length % 512
    if (remainder !== 0) blocks.push(Buffer.alloc(512 - remainder, 0))
  }
  blocks.push(Buffer.alloc(1024, 0)) // end-of-archive marker
  return gzipSync(Buffer.concat(blocks), {mtime: 0, level: 9} as never)
}

/**
 * List the entry names of a deterministic tar.gz, in archive order.
 * Used by the game validator (and the proof) to assert the archive carries
 * its entry document at the root. Names under 100 bytes only — the
 * deterministic writer never emits a ustar prefix.
 */
export function listTarGzEntries(tgz: Buffer): string[] {
  const tar = gunzipSync(tgz)
  const entries: string[] = []
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
    const sizeText = header.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim()
    const size = parseInt(sizeText, 8)
    if (!name) break
    entries.push(name)
    offset += 512 + Math.ceil((Number.isFinite(size) ? size : 0) / 512) * 512
  }
  return entries
}

/** Gzip size of the package bytes (the compressed-size check). */
export function gzippedSize(bytes: Buffer): number {
  return gzipSync(bytes).length
}

let phaserVendorCache: {bytes: Buffer; sha256: string} | null = null
/**
 * The pinned vendored Phaser 4.2.1 build, read once from the repo file.
 * The file is template content (like the template manifests), not a
 * runtime input: its bytes are pinned by FORGE_PHASER_421_SHA256 and a
 * mismatch fails loudly at load time, never silently.
 */
export function loadPhaserVendor(): {bytes: Buffer; sha256: string} {
  if (phaserVendorCache) return phaserVendorCache
  const path = new URL('./vendor/phaser-4.2.1.min.js', import.meta.url)
  const bytes = readFileSync(path)
  const sha256 = sha256Hex(bytes)
  if (sha256 !== FORGE_PHASER_421_SHA256) {
    fail('FORGE_UNGENERATABLE', `Pinned Phaser vendor file hash mismatch: expected ${FORGE_PHASER_421_SHA256}, got ${sha256}`)
  }
  phaserVendorCache = {bytes, sha256}
  return phaserVendorCache
}
