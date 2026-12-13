import {canonicalMutationJsonStringify, sha256Hex} from '@modula/greenfield-protocol'

/**
 * DIMON preparation slice 5 — canonical wardrobe asset metadata (inactive).
 *
 * This is a versioned document shape plus a digest, and nothing else. No
 * digest is persisted by this package, no route serves it, and it implies no
 * token, wallet, balance, mint, sale or value. DIMON is not active yet.
 * The document is chain-free: a GreenField registry document with no
 * address, collection, token or network field, so it assumes neither
 * Dimon's own future formats nor Ethereum, EVM or any other chain's.
 *
 * Canonicaliser decision, recorded once and pinned by tests: new asset
 * metadata uses the strict `canonicalMutationJsonStringify` from
 * `@modula/greenfield-protocol` (NFC strings and keys, finite/safe numbers,
 * `-0` folded to `0`, plain objects only, code-point key order). The
 * historical `canonicalJsonStringify` stays where it already is — Genesis
 * and marketplace certificates, and the P0 catalogue `metadataHash` — so no
 * existing hash changes representation. The two canonicalisers can disagree
 * (for example on NFD text), which is exactly why the choice is made here,
 * in writing, before any asset digest is stored or published anywhere.
 *
 * The document is deliberately narrow:
 *
 * - One subject kind only: a wardrobe cosmetic edition copy. A bonded
 *   Personal, its DNA or certificate, a character, an essential, an earned
 *   or soulbound piece, Awakening and Specialist unlocks have no kind here
 *   and therefore cannot be described by this schema at all.
 * - No personal-data field: no account id, name of a person, holder, DNA or
 *   address. The creator is either `official` or a public registry id in
 *   its own `modula:moliboo:creator:` namespace, and an account-UUID-shaped
 *   suffix is refused — a bare or re-prefixed account id does not parse.
 * - No commercial state: no price, access, listing, holder or transfer
 *   history. Changing how a piece is offered never rewrites what it is.
 * - No effects: `competitiveEffects` is pinned to `none`. Buff definitions
 *   (migration 083, unvalidated JSONB beyond "is an object") are not part of
 *   a collectible's metadata.
 * - Traits are a closed v1 vocabulary, not free-form key/value text: the
 *   four descriptive P0 catalogue columns that are not already top-level
 *   fields (`family`, `setId`, `iconKey`, `palette`), each with its own
 *   value shape. There is no trait key for a holder, an account, a price,
 *   rarity, access or a buff, and no value shape that carries a sentence
 *   or an account UUID. A new trait key means a new schema
 *   version. A denylist was rejected on review (2026-12-13) as bypassable.
 * - Derivation rule, because a parser proves shape and not provenance: a
 *   document is built only from the reviewed registry and catalogue rows
 *   for the copy — `name` (the one free-text field, 1–80 characters as in
 *   migration 083) is that reviewed row's name verbatim, never caller text,
 *   a holder, a profile or a listing title, and review must refuse a row
 *   name that carries personal data, a price or an effects claim; traits
 *   are each non-null descriptive column of that row (palette colours
 *   upper-cased and comma-joined in row order); registry and creator ids
 *   are the registry's own minted columns, never copied from, derived from
 *   or a hash of an account id. Slice 3 storage must keep those columns
 *   separate and prove the derivation before a digest is persisted. What
 *   this parser guarantees on untrusted input is the closed shape above;
 *   it cannot judge what a reviewed name means.
 * - Registry issuance only (Andrei, 2026-12-13): Official numbering is
 *   Modula-only and creator runs are registry-numbered, reviewed and under
 *   binding caps, so `editionIssuance` pins all three. Self-issued scarcity
 *   has no document here. The parser can only require the assertion; slice 3
 *   storage must prove it (review state, a cap that can never rise) before a
 *   digest is ever persisted.
 * - Not a certificate. OD-007 stands as accepted 2026-12-13: the Genesis
 *   non-transferable birth record is established, and NFT or licence
 *   certificates are unestablished. This digest describes a cosmetic copy;
 *   it certifies nothing, references no Genesis record, and must never be
 *   presented as a certificate.
 * - Server rows only. Wardrobe UI waits for real server rows and a canonical
 *   equip path (2026-12-13), and so does this schema: a document is derived
 *   from registry rows, never from client-only sprite ids. The synthetic
 *   fixture in the tests is a test, not a catalogue piece.
 * - Canon stays out. The frozen canon (first 100, Legends #101-115
 *   non-wearable, Series 2 #116-215 draft, Pebble #010, never renumber) is
 *   citizens, not wardrobe: no character id, slot or kind fits this schema.
 *
 * Unknown fields are rejected rather than dropped, so a digest can never
 * silently cover less than the document a caller handed in. A new field
 * means a new schema version.
 */

export const WARDROBE_ASSET_METADATA_SCHEMA = 'modula.moliboo.wardrobe-asset-metadata.v1' as const

/** The canonicaliser the v1 schema is defined over. See the header. */
export const WARDROBE_ASSET_METADATA_CANONICALISER =
  '@modula/greenfield-protocol canonicalMutationJsonStringify' as const

/** Cosmetic slots from migration 083. `character` (084) is not a cosmetic. */
export const WARDROBE_ASSET_SLOTS = [
  'headwear',
  'hair',
  'face',
  'top',
  'outerwear',
  'bottom',
  'footwear',
  'back',
  'handheld',
  'aura',
] as const

export type WardrobeAssetSlot = (typeof WARDROBE_ASSET_SLOTS)[number]

/**
 * The whole v1 trait vocabulary: the descriptive P0 catalogue columns
 * (migration 083) that are not already top-level fields. `family` and
 * `setId` are nullable on a catalogue row, so traits are a subset; rarity,
 * access, sort order, unlocks and buffs are deliberately not descriptive
 * metadata and have no key.
 */
export const WARDROBE_ASSET_TRAIT_KEYS = ['family', 'iconKey', 'palette', 'setId'] as const

export type WardrobeAssetTraitKey = (typeof WARDROBE_ASSET_TRAIT_KEYS)[number]

export type WardrobeAssetCreator =
  | {kind: 'official'}
  /** `modula:moliboo:creator:<registry-minted id>` — see the header. */
  | {kind: 'creator'; publicRegistryId: string}

export type WardrobeAssetTrait = {key: WardrobeAssetTraitKey; value: string}

export type WardrobeAssetMetadataV1 = {
  schema: typeof WARDROBE_ASSET_METADATA_SCHEMA
  assetKind: 'wardrobe-cosmetic-edition-copy'
  /** Registry id of this copy (slice 3 mints it; no such row exists yet). */
  registryId: string
  editionRegistryId: string
  /** P0 catalogue id: `modula:moliboo:wardrobe:moliboo.item.<slug>`. */
  catalogueId: string
  name: string
  slot: WardrobeAssetSlot
  copyNumber: number
  supplyCap: number
  creator: WardrobeAssetCreator
  /** Art bytes by digest, from the content-addressed blob chain (059). */
  art: {sha256: string; mediaType: string}
  /** Closed vocabulary, sorted by key, keys unique — see the parser. */
  traits: WardrobeAssetTrait[]
  /**
   * Resale royalty as accepted 2026-12-13: platform 10% fixed, creator
   * 0–15% fixed at listing (10% is the product default, applied by the
   * listing path, not invented here). Registry-enforced in app; no external
   * venue is promised to honour it.
   */
  royalty: {platformBasisPoints: 1000; creatorBasisPoints: number}
  licence: {reference: string; sha256: string}
  /** Pinned in v1: Modula-registry numbering, reviewed, cap binding. */
  editionIssuance: {numberingAuthority: 'modula-registry'; reviewed: true; supplyCapBinding: true}
  competitiveEffects: 'none'
}

export type WardrobeAssetMetadataDigest = {
  schema: typeof WARDROBE_ASSET_METADATA_SCHEMA
  canonicaliser: typeof WARDROBE_ASSET_METADATA_CANONICALISER
  algorithm: 'sha256'
  digest: string
  canonicalJson: string
}

export class WardrobeAssetMetadataError extends Error {
  readonly code = 'WARDROBE_ASSET_METADATA_INVALID'

  constructor(message: string) {
    super(message)
    this.name = 'WardrobeAssetMetadataError'
  }
}

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,191}$/
const CATALOGUE_ID = /^modula:moliboo:wardrobe:moliboo\.item\.[a-z0-9_]+$/
const SHA256 = /^[0-9a-f]{64}$/
const MEDIA_TYPE = /^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9.+-]*$/
const CREATOR_REGISTRY_ID = /^modula:moliboo:creator:([a-z0-9][a-z0-9_-]{0,63})$/
const ACCOUNT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/**
 * One value shape per trait key, matching the catalogue row it is derived
 * from: a family slug, an outfit set id, an icon key, and the palette
 * colours upper-cased and comma-joined in row order (at most eight). None
 * of these shapes admits whitespace or an account UUID.
 */
const TRAIT_VALUE: Record<WardrobeAssetTraitKey, RegExp> = {
  family: /^[a-z][a-z0-9_]{0,63}$/,
  iconKey: /^[a-z][a-z0-9_]{0,95}$/,
  palette: /^#[0-9A-F]{6}(,#[0-9A-F]{6}){0,7}$/,
  setId: /^moliboo\.outfit\.[a-z0-9_]+$/,
}
const CONTROL = /[\u0000-\u001f\u007f]/

function invalid(message: string): never {
  throw new WardrobeAssetMetadataError(message)
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(`${path} must be an object`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) invalid(`${path} must be a plain object`)
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) invalid(`${path} has unknown field ${key}; a new field means a new schema version`)
  }
  for (const key of keys) {
    if (!(key in value)) invalid(`${path} is missing ${key}`)
  }
}

function text(value: unknown, path: string, maxLength: number): string {
  if (typeof value !== 'string') invalid(`${path} must be a string`)
  const normalized = (value as string).normalize('NFC')
  if (normalized.length === 0 || normalized.length > maxLength) invalid(`${path} must be 1–${maxLength} characters`)
  if (CONTROL.test(normalized)) invalid(`${path} must not contain control characters`)
  if (normalized !== normalized.trim()) invalid(`${path} must not have leading or trailing whitespace`)
  return normalized
}

function identifier(value: unknown, path: string): string {
  const parsed = text(value, path, 192)
  if (!IDENTIFIER.test(parsed)) invalid(`${path} is not a registry identifier`)
  return parsed
}

function sha256(value: unknown, path: string): string {
  const parsed = text(value, path, 64)
  if (!SHA256.test(parsed)) invalid(`${path} must be a lowercase hex SHA-256 digest`)
  return parsed
}

function integer(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(`${path} must be a safe integer`)
  const parsed = Object.is(value, -0) ? 0 : (value as number)
  if (parsed < min || parsed > max) invalid(`${path} must be between ${min} and ${max}`)
  return parsed
}

function parseCreator(value: unknown): WardrobeAssetCreator {
  const creator = record(value, 'creator')
  if (creator.kind === 'official') {
    exactKeys(creator, ['kind'], 'creator')
    return {kind: 'official'}
  }
  if (creator.kind === 'creator') {
    exactKeys(creator, ['kind', 'publicRegistryId'], 'creator')
    const publicRegistryId = text(creator.publicRegistryId, 'creator.publicRegistryId', 192)
    const match = CREATOR_REGISTRY_ID.exec(publicRegistryId)
    if (!match) {
      invalid('creator.publicRegistryId must be a modula:moliboo:creator: registry id; a bare account id is not one')
    }
    if (ACCOUNT_UUID.test(match[1] as string)) {
      invalid('creator.publicRegistryId must be minted by the registry, not an account UUID with a prefix')
    }
    return {kind: 'creator', publicRegistryId}
  }
  return invalid('creator.kind must be official or creator')
}

function parseTraits(value: unknown): WardrobeAssetTrait[] {
  if (!Array.isArray(value)) invalid('traits must be an array')
  if (value.length > WARDROBE_ASSET_TRAIT_KEYS.length) {
    invalid(`traits must have at most ${WARDROBE_ASSET_TRAIT_KEYS.length} entries, one per v1 trait key`)
  }
  const traits = value.map((entry, index) => {
    const trait = record(entry, `traits[${index}]`)
    exactKeys(trait, ['key', 'value'], `traits[${index}]`)
    const key = trait.key
    if (typeof key !== 'string' || !(WARDROBE_ASSET_TRAIT_KEYS as readonly string[]).includes(key)) {
      invalid(`traits[${index}].key is not in the v1 trait vocabulary (${WARDROBE_ASSET_TRAIT_KEYS.join(', ')})`)
    }
    const traitKey = key as WardrobeAssetTraitKey
    const traitValue = text(trait.value, `traits[${index}].value`, 160)
    if (!TRAIT_VALUE[traitKey].test(traitValue)) {
      invalid(`traits[${index}].value is not a ${traitKey} value`)
    }
    return {key: traitKey, value: traitValue}
  })
  const keys = new Set(traits.map(trait => trait.key))
  if (keys.size !== traits.length) invalid('traits keys must be unique')
  // The canonicaliser preserves array order, so the schema defines the order:
  // trait keys are ASCII, and sorting here makes the digest independent of
  // the order a caller happened to list traits in.
  return traits.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
}

/**
 * Validate and normalise an untrusted document into v1 metadata. This is the
 * only way in: the digest functions below re-parse, so a hand-built object
 * with an extra field or unsorted traits cannot produce a v1 digest.
 */
export function parseWardrobeAssetMetadataV1(input: unknown): WardrobeAssetMetadataV1 {
  const document = record(input, 'metadata')
  exactKeys(
    document,
    [
      'schema',
      'assetKind',
      'registryId',
      'editionRegistryId',
      'catalogueId',
      'name',
      'slot',
      'copyNumber',
      'supplyCap',
      'creator',
      'art',
      'traits',
      'royalty',
      'licence',
      'editionIssuance',
      'competitiveEffects',
    ],
    'metadata',
  )
  if (document.schema !== WARDROBE_ASSET_METADATA_SCHEMA) {
    invalid(`schema must be ${WARDROBE_ASSET_METADATA_SCHEMA}`)
  }
  if (document.assetKind !== 'wardrobe-cosmetic-edition-copy') {
    invalid('assetKind must be wardrobe-cosmetic-edition-copy; nothing else has a kind in this schema')
  }
  if (document.competitiveEffects !== 'none') invalid('competitiveEffects must be none')

  const catalogueId = text(document.catalogueId, 'catalogueId', 192)
  if (!CATALOGUE_ID.test(catalogueId)) {
    invalid('catalogueId must be a P0 cosmetic catalogue id (modula:moliboo:wardrobe:moliboo.item.<slug>)')
  }
  const slot = document.slot
  if (typeof slot !== 'string' || !(WARDROBE_ASSET_SLOTS as readonly string[]).includes(slot)) {
    invalid('slot must be a cosmetic slot')
  }

  const copyNumber = integer(document.copyNumber, 'copyNumber', 1, Number.MAX_SAFE_INTEGER)
  const supplyCap = integer(document.supplyCap, 'supplyCap', 1, Number.MAX_SAFE_INTEGER)
  if (copyNumber > supplyCap) invalid('copyNumber must not exceed supplyCap')

  const creator = parseCreator(document.creator)

  const art = record(document.art, 'art')
  exactKeys(art, ['sha256', 'mediaType'], 'art')
  const mediaType = text(art.mediaType, 'art.mediaType', 127)
  if (!MEDIA_TYPE.test(mediaType)) invalid('art.mediaType is not a media type')

  const royalty = record(document.royalty, 'royalty')
  exactKeys(royalty, ['platformBasisPoints', 'creatorBasisPoints'], 'royalty')
  if (royalty.platformBasisPoints !== 1000) invalid('royalty.platformBasisPoints must be 1000 in v1')
  const creatorBasisPoints = integer(royalty.creatorBasisPoints, 'royalty.creatorBasisPoints', 0, 1500)
  if (creator.kind === 'official' && creatorBasisPoints !== 0) {
    invalid('an official piece has no external creator, so royalty.creatorBasisPoints must be 0')
  }

  const licence = record(document.licence, 'licence')
  exactKeys(licence, ['reference', 'sha256'], 'licence')

  const issuance = record(document.editionIssuance, 'editionIssuance')
  exactKeys(issuance, ['numberingAuthority', 'reviewed', 'supplyCapBinding'], 'editionIssuance')
  if (issuance.numberingAuthority !== 'modula-registry') {
    invalid('editionIssuance.numberingAuthority must be modula-registry; Official numbering is Modula-only and creator runs are registry-numbered')
  }
  if (issuance.reviewed !== true) invalid('editionIssuance.reviewed must be true; an unreviewed run has no asset metadata')
  if (issuance.supplyCapBinding !== true) invalid('editionIssuance.supplyCapBinding must be true; a cap that can rise is not a cap')

  return {
    schema: WARDROBE_ASSET_METADATA_SCHEMA,
    assetKind: 'wardrobe-cosmetic-edition-copy',
    registryId: identifier(document.registryId, 'registryId'),
    editionRegistryId: identifier(document.editionRegistryId, 'editionRegistryId'),
    catalogueId,
    name: text(document.name, 'name', 80),
    slot: slot as WardrobeAssetSlot,
    copyNumber,
    supplyCap,
    creator,
    art: {sha256: sha256(art.sha256, 'art.sha256'), mediaType},
    traits: parseTraits(document.traits),
    royalty: {platformBasisPoints: 1000, creatorBasisPoints},
    licence: {reference: identifier(licence.reference, 'licence.reference'), sha256: sha256(licence.sha256, 'licence.sha256')},
    editionIssuance: {numberingAuthority: 'modula-registry', reviewed: true, supplyCapBinding: true},
    competitiveEffects: 'none',
  }
}

export function canonicalWardrobeAssetMetadataJson(input: unknown): string {
  return canonicalMutationJsonStringify(parseWardrobeAssetMetadataV1(input))
}

/** SHA-256 over the canonical v1 document. Computed, never persisted here. */
export async function digestWardrobeAssetMetadataV1(input: unknown): Promise<WardrobeAssetMetadataDigest> {
  const canonicalJson = canonicalWardrobeAssetMetadataJson(input)
  return {
    schema: WARDROBE_ASSET_METADATA_SCHEMA,
    canonicaliser: WARDROBE_ASSET_METADATA_CANONICALISER,
    algorithm: 'sha256',
    digest: await sha256Hex(canonicalJson),
    canonicalJson,
  }
}
