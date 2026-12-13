import {sql, type Kysely, type Transaction} from 'kysely'

import type {ModulaDb} from '../../database/client.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {isUuid} from '../moliboo-genesis/dna.js'
import {
  buildMarketplaceCertificateStatement,
  isCertificateRegistryId,
  marketplaceCertificateStatementHash,
  newCertificateRegistryId,
  newCreatorRegistryId,
  newEditionRegistryId,
  verifyMarketplaceCertificateSignature,
  type MarketplaceCertificateType,
} from './certificates.js'
import {
  buildMolibooWardrobeCatalogueItem,
  MOLIBOO_WARDROBE_CATALOGUE_SCHEMA,
  type MolibooWardrobeAccess,
} from './p0-catalogue.js'
import {SLOTS} from '../moliboo-game/rules.js'

type Exec = Kysely<any> | Transaction<any>

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CHARACTER_ID = /^moliboo\.[0-9]{1,4}$/
const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,159}$/
const SLUG = /^[a-z0-9][a-z0-9-]{1,63}$/
const CURRENCY = /^[A-Z]{3}$/

const DISTRIBUTION_MODELS = [
  'open', 'limited', 'one_of_one', 'exclusive', 'creator_release', 'commission', 'seasonal', 'licensed',
] as const
const RARITIES = ['common', 'rare', 'epic', 'legendary'] as const
const LISTING_TYPES = ['adoption', 'accessory', 'limited_edition', 'creator'] as const
const LISTING_STATUSES = ['draft', 'active', 'paused', 'sold_out', 'withdrawn'] as const
const EDITION_STATUSES = ['upcoming', 'active', 'sold_out', 'closed'] as const

type DistributionModel = (typeof DISTRIBUTION_MODELS)[number]
type Rarity = (typeof RARITIES)[number]
type ListingType = (typeof LISTING_TYPES)[number]

/** The honest no-payment boundary. No payment, checkout, charge, refund
 * or wallet code exists anywhere in this domain: a priced listing records
 * a price only, and the adoption/acquire step refuses with this code
 * until a payment path is designed and authorised. */
export const PURCHASE_NOT_AVAILABLE_MESSAGE =
  'This listing has a price, but payment is not wired yet — purchases are not available. Free listings can be adopted now.'

type ListingRow = {
  listing_id: string
  listing_type: string
  status: string
  character_id: string | null
  creator_character_id: string | null
  edition_id: string | null
  accessory_id: string | null
  price_amount_minor: number | null
  price_currency: string
  distribution_model: string
  rarity: string | null
  supply_total: number | null
  supply_claimed: number
  created_at: Date
  updated_at: Date
}

type EditionRow = {
  edition_id: string
  registry_id: string
  character_id: string
  name: string
  distribution_model: string
  rarity: string
  supply_total: number
  claimed_count: number
  status: string
  created_at: Date
  updated_at: Date
}

type AccessoryRow = {
  accessory_id: string
  item_id: string
  sku: string
  price_amount_minor: number | null
  price_currency: string
  distribution_model: string
  active: boolean
  created_at: Date
  updated_at: Date
}

type ItemRow = {
  item_id: string
  name: string
  slot: string
  rarity: string
  access: string
  icon_key: string
  item_type: string
  character_id: string | null
  active: boolean
  wearable?: boolean
  revoked_at?: Date | null
}

type CharacterRow = {
  character_id: string
  character_number: number
  character_key: string
  display_name: string
  family_id: string
  series: number
}

type CreatorCharacterRow = {
  creator_character_id: string
  registry_id: string
  creator_account_id: string
  name: string
  description: string | null
  personality: Record<string, unknown>
  status: string
  review_note: string | null
  reviewed_by: string | null
  reviewed_at: Date | null
  created_at: Date
  updated_at: Date
}

type AdoptionRow = {
  adoption_id: string
  account_id: string
  character_id: string | null
  creator_character_id: string | null
  edition_copy_id: string | null
  listing_id: string
  certificate_id: string
  adopted_at: Date
  created_at: Date
  updated_at: Date
}

type CertificateRow = {
  certificate_id: string
  registry_id: string
  certificate_type: string
  adoption_id: string | null
  edition_copy_id: string | null
  creator_character_id: string | null
  subject_registry_id: string
  immutable_hash: string
  signature: string | null
  signature_key_id: string | null
  signature_state: 'unsigned' | 'signed'
  issued_at: Date
  verified_at: Date | null
  created_at: Date
  updated_at: Date
}

export type MarketplaceListing = {
  listingId: string
  listingType: string
  status: string
  characterId: string | null
  creatorCharacterId: string | null
  editionId: string | null
  accessoryId: string | null
  /** Admin create responses only. Public P0 reads omit prices entirely:
   * no payment rails have been chosen, so a price is not an offer. */
  priceAmountMinor?: number | null
  priceCurrency?: string
  distributionModel: string
  rarity: string | null
  supplyTotal: number | null
  supplyClaimed: number
  createdAt: string
  updatedAt: string
  target: Record<string, unknown> | null
}

export type MarketplaceEdition = {
  editionId: string
  registryId: string
  characterId: string
  name: string
  distributionModel: string
  rarity: string
  supplyTotal: number
  claimedCount: number
  status: string
  createdAt: string
  updatedAt: string
  character: {characterId: string; number: number; key: string; name: string; familyId: string; series: number} | null
}

export type MarketplaceAccessory = {
  accessoryId: string
  itemId: string
  sku: string
  name: string
  slot: string
  rarity: string
  iconKey: string
  /** Admin create responses only. Public P0 reads omit prices entirely:
   * no payment rails have been chosen, so a price is not an offer. */
  priceAmountMinor?: number | null
  priceCurrency?: string
  distributionModel: string
  active: boolean
  createdAt: string
  updatedAt: string
}

export type MarketplaceCreatorCharacter = {
  creatorCharacterId: string
  registryId: string
  creatorAccountId: string
  name: string
  description: string | null
  personality: Record<string, unknown>
  status: string
  reviewNote: string | null
  reviewedBy: string | null
  reviewedAt: string | null
  createdAt: string
  updatedAt: string
}

export type MarketplaceCertificate = {
  registryId: string
  type: string
  subjectRegistryId: string
  hash: string
  signatureState: 'unsigned' | 'signed'
  signatureKeyId: string | null
  issuedAt: string
}

export type MarketplaceAdoption = {
  adoptionId: string
  characterId: string | null
  creatorCharacterId: string | null
  editionCopyId: string | null
  editionNumber: number | null
  listingId: string
  adoptedAt: string
  target: Record<string, unknown> | null
  certificate: MarketplaceCertificate
}

export type MarketplaceCertificateVerification = {
  certificate: MarketplaceCertificate
  verification: {
    recordValid: boolean
    signatureStatus: 'unsigned-awaiting-signature' | 'signed' | 'invalid'
    signatureValid: boolean | null
    verified: boolean
  }
}

export type MarketplaceAccessoryOwnership = {
  ownershipId: string
  accessoryId: string
  itemId: string
  sku: string
  name: string
  slot: string
  rarity: string
  sourceListingId: string | null
  acquiredAt: string
}

function characterSummary(row: CharacterRow | null) {
  return row
    ? {
        characterId: row.character_id,
        number: row.character_number,
        key: row.character_key,
        name: row.display_name,
        familyId: row.family_id,
        series: row.series,
      }
    : null
}

function listingDto(
  row: ListingRow,
  target: Record<string, unknown> | null,
  options: {includePrice?: boolean} = {},
): MarketplaceListing {
  return {
    listingId: row.listing_id,
    listingType: row.listing_type,
    status: row.status,
    characterId: row.character_id,
    creatorCharacterId: row.creator_character_id,
    editionId: row.edition_id,
    accessoryId: row.accessory_id,
    ...(options.includePrice
      ? {priceAmountMinor: row.price_amount_minor, priceCurrency: row.price_currency}
      : {}),
    distributionModel: row.distribution_model,
    rarity: row.rarity,
    supplyTotal: row.supply_total,
    supplyClaimed: row.supply_claimed,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    target,
  }
}

function editionDto(row: EditionRow, character: CharacterRow | null): MarketplaceEdition {
  return {
    editionId: row.edition_id,
    registryId: row.registry_id,
    characterId: row.character_id,
    name: row.name,
    distributionModel: row.distribution_model,
    rarity: row.rarity,
    supplyTotal: row.supply_total,
    claimedCount: row.claimed_count,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    character: characterSummary(character),
  }
}

function accessoryDto(
  row: AccessoryRow,
  item: ItemRow,
  options: {includePrice?: boolean} = {},
): MarketplaceAccessory {
  return {
    accessoryId: row.accessory_id,
    itemId: row.item_id,
    sku: row.sku,
    name: item.name,
    slot: item.slot,
    rarity: item.rarity,
    iconKey: item.icon_key,
    ...(options.includePrice
      ? {priceAmountMinor: row.price_amount_minor, priceCurrency: row.price_currency}
      : {}),
    distributionModel: row.distribution_model,
    active: row.active,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

function creatorCharacterDto(row: CreatorCharacterRow): MarketplaceCreatorCharacter {
  return {
    creatorCharacterId: row.creator_character_id,
    registryId: row.registry_id,
    creatorAccountId: row.creator_account_id,
    name: row.name,
    description: row.description,
    personality: row.personality,
    status: row.status,
    reviewNote: row.review_note,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at ? row.reviewed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

function certificateDto(row: CertificateRow): MarketplaceCertificate {
  return {
    registryId: row.registry_id,
    type: row.certificate_type,
    subjectRegistryId: row.subject_registry_id,
    hash: row.immutable_hash,
    signatureState: row.signature_state,
    signatureKeyId: row.signature_key_id,
    issuedAt: row.issued_at.toISOString(),
  }
}

function adoptionDto(
  row: AdoptionRow,
  certificate: CertificateRow,
  editionNumber: number | null,
  target: Record<string, unknown> | null,
): MarketplaceAdoption {
  return {
    adoptionId: row.adoption_id,
    characterId: row.character_id,
    creatorCharacterId: row.creator_character_id,
    editionCopyId: row.edition_copy_id,
    editionNumber,
    listingId: row.listing_id,
    adoptedAt: row.adopted_at.toISOString(),
    target,
    certificate: certificateDto(certificate),
  }
}

function statementFor(row: CertificateRow) {
  const subjectId = row.adoption_id ?? row.edition_copy_id ?? row.creator_character_id
  if (!subjectId) fail('SERVER_ERROR', 'Marketplace certificate has no subject')
  return buildMarketplaceCertificateStatement({
    certificateRegistryId: row.registry_id,
    certificateType: row.certificate_type as MarketplaceCertificateType,
    subjectId,
    subjectRegistryId: row.subject_registry_id,
    issuedAt: row.issued_at,
  })
}

function object(value: unknown, field: string): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('VALIDATION_FAILED', `${field} must be an object`)
  return value as Record<string, any>
}

function rejectUnknown(value: Record<string, unknown>, allowed: string[]) {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key))
  if (unknown.length) fail('VALIDATION_FAILED', `Unknown fields: ${unknown.sort().join(', ')}`)
}

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    fail('VALIDATION_FAILED', `${field} must be between 1 and ${max} characters`)
  }
  return (value as string).trim()
}

function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    fail('VALIDATION_FAILED', `${field} is invalid`)
  }
  return (value as string).trim()
}

function optionalInteger(value: unknown, field: string, min: number, max: number): number | null {
  if (value === undefined || value === null || value === '') return null
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (!Number.isSafeInteger(number) || Number(number) < min || Number(number) > max) {
    fail('VALIDATION_FAILED', `${field} is invalid`)
  }
  return Number(number)
}

function requiredEnum<T extends readonly string[]>(value: unknown, field: string, allowed: T): T[number] {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    fail('VALIDATION_FAILED', `${field} must be one of: ${allowed.join(', ')}`)
  }
  return value as T[number]
}

function optionalEnum<T extends readonly string[]>(value: unknown, field: string, allowed: T): T[number] | null {
  if (value === undefined || value === null || value === '') return null
  return requiredEnum(value, field, allowed)
}

function pageLimit(value: unknown) {
  return optionalInteger(value, 'limit', 1, 50) ?? 20
}

function encodeCursor(createdAt: Date, id: string) {
  return Buffer.from(JSON.stringify({createdAt: createdAt.toISOString(), id})).toString('base64url')
}

function decodeCursor(value: unknown): {createdAt: Date; id: string} | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 512) fail('INVALID_CURSOR', 'Invalid marketplace cursor')
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    const createdAt = new Date(parsed.createdAt)
    if (!Number.isFinite(createdAt.getTime()) || typeof parsed.id !== 'string' || !UUID_PATTERN.test(parsed.id)) {
      throw new Error()
    }
    return {createdAt, id: parsed.id}
  } catch {
    fail('INVALID_CURSOR', 'Invalid marketplace cursor')
  }
}

function requiredUuid(value: unknown, field: string): string {
  if (!isUuid(value)) fail('VALIDATION_FAILED', `${field} is invalid`)
  return value as string
}

function requiredCharacterId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !CHARACTER_ID.test(value)) fail('VALIDATION_FAILED', `${field} is invalid`)
  return value
}

/**
 * Moliboo Marketplace — adoption, accessories, limited editions and
 * creator publication (master doc §10). Server side only.
 *
 * Hard boundaries, enforced here and in migration 112:
 * * NO payments. A priced listing records a price only; adopt/acquire
 *   refuse priced listings with 409 PURCHASE_NOT_AVAILABLE.
 * * A Personal Genesis companion is NEVER adoptable. Listings can only
 *   target official characters, approved Creator characters, editions
 *   or accessories — no reference to a Genesis instance exists anywhere
 *   in the Marketplace schema, and adopt() additionally rejects any
 *   MLB-GEN- id outright.
 * * Creator approval makes a character marketplace-eligible; it never
 *   makes it official (Creator characters stay out of
 *   greenfield_moliboo_characters).
 * * Adopting a character, or acquiring an accessory, also grants the
 *   underlying item in greenfield_moliboo_inventory (source
 *   'marketplace') so the adopted character / accessory can be equipped
 *   through the existing PUT /v1/me/moliboos/outfit. There is no second
 *   equip path.
 * * Limited-edition claims serialise on a per-edition advisory lock
 *   inside one transaction; the edition_number UNIQUE guard is the
 *   final backstop against a double claim.
 */

/** Statuses a public caller may ever see. Caller-supplied status is not
 * accepted on public reads: draft, paused, withdrawn, upcoming and closed
 * rows are not public because someone asked for them by name. */
const PUBLIC_LISTING_STATUSES = ['active', 'sold_out'] as const
const PUBLIC_EDITION_STATUSES = ['active', 'sold_out'] as const

/**
 * The P0 accessory fence (083 audit, 2026-12-13). A marketplace accessory
 * grants inventory on acquire, so only a free, active, wearable,
 * unrevoked cosmetic may ever be one. Earnable items stay earned through
 * their exact quest (the shop is not a shortcut around care), premium
 * items stay out until payment rails are separately chosen, and character
 * items are never accessories. Checked at create, at listing, on public
 * reads and again at acquire, so a row created before this fence fails
 * closed instead of being grandfathered in.
 */
function isP0AccessoryItem(item: ItemRow): boolean {
  return item.item_type === 'cosmetic'
    && item.access === 'free'
    && item.active
    && item.wearable !== false
    && !item.revoked_at
}

function requireP0AccessoryItem(item: ItemRow): void {
  if (item.item_type !== 'cosmetic') {
    fail('VALIDATION_FAILED', 'Only cosmetic items can be marketplace accessories')
  }
  if (!item.active) fail('VALIDATION_FAILED', 'Only active items can be marketplace accessories')
  if (item.access !== 'free') {
    fail('VALIDATION_FAILED', 'Only free items can be marketplace accessories; earnable items are earned through their quest and premium items are not offered')
  }
  if (item.wearable === false || item.revoked_at) {
    fail('VALIDATION_FAILED', 'Only wearable, unrevoked items can be marketplace accessories')
  }
}

export class MolibooMarketplaceService {
  constructor(private readonly db: ModulaDb) {}

  private get exec(): Exec {
    return this.db as unknown as Kysely<any>
  }

  // ---- public catalogue ----

  async listListings(input: {
    cursor?: unknown
    limit?: unknown
    kind?: unknown
    rarity?: unknown
    distribution?: unknown
    characterId?: unknown
    status?: unknown
  } = {}) {
    const limit = pageLimit(input.limit)
    const after = decodeCursor(input.cursor)
    const kind = optionalEnum(input.kind, 'kind', LISTING_TYPES) as ListingType | null
    const rarity = optionalEnum(input.rarity, 'rarity', RARITIES) as Rarity | null
    const distribution = optionalEnum(input.distribution, 'distribution', DISTRIBUTION_MODELS) as DistributionModel | null
    const characterId = input.characterId === undefined || input.characterId === null || input.characterId === ''
      ? null
      : requiredCharacterId(input.characterId, 'characterId')
    // input.status is deliberately not honoured on a public read.
    void input.status
    let query = this.exec
      .selectFrom('greenfield_moliboo_marketplace_listings as listing')
      .leftJoin('greenfield_moliboo_characters as character', 'character.character_id', 'listing.character_id')
      .leftJoin(
        'greenfield_moliboo_creator_characters as creator',
        'creator.creator_character_id',
        'listing.creator_character_id',
      )
      .leftJoin(
        'greenfield_moliboo_marketplace_editions as edition',
        'edition.edition_id',
        'listing.edition_id',
      )
      .leftJoin(
        'greenfield_moliboo_marketplace_accessories as accessory',
        'accessory.accessory_id',
        'listing.accessory_id',
      )
      .leftJoin('greenfield_moliboo_items as item', 'item.item_id', 'accessory.item_id')
      .selectAll('listing')
      .select([
        'character.character_id as character_character_id',
        'character.character_number as character_number',
        'character.character_key as character_key',
        'character.display_name as character_display_name',
        'character.family_id as character_family_id',
        'character.series as character_series',
        'creator.creator_character_id as creator_id',
        'creator.registry_id as creator_registry_id',
        'creator.name as creator_name',
        'edition.edition_id as edition_row_id',
        'edition.registry_id as edition_registry_id',
        'edition.name as edition_name',
        'edition.supply_total as edition_supply_total',
        'edition.claimed_count as edition_claimed_count',
        'edition.status as edition_status',
        'accessory.accessory_id as accessory_row_id',
        'accessory.sku as accessory_sku',
        'item.name as item_name',
        'item.slot as item_slot',
        'item.rarity as item_rarity',
        'item.icon_key as item_icon_key',
        'accessory.active as accessory_active',
        'accessory.distribution_model as accessory_distribution',
        'item.access as item_access',
        'item.item_type as item_item_type',
        'item.active as item_active',
        'item.wearable as item_wearable',
        'item.revoked_at as item_revoked_at',
      ])
      .where('listing.status', 'in', [...PUBLIC_LISTING_STATUSES])
      // An accessory listing is public only while the listing and the
      // accessory itself pass the P0 fence; legacy earnable/premium rows
      // and legacy non-open listings (an unprovable scarcity claim, since
      // accessory supply is enforced nowhere) fail closed.
      .where(eb => eb.or([
        eb('listing.listing_type', '!=', 'accessory'),
        eb.and([
          eb('listing.distribution_model', '=', 'open'),
          eb('accessory.active', '=', true),
          eb('accessory.distribution_model', '=', 'open'),
          eb('item.item_type', '=', 'cosmetic'),
          eb('item.access', '=', 'free'),
          eb('item.active', '=', true),
          eb('item.wearable', '=', true),
          eb('item.revoked_at', 'is', null),
        ]),
      ]))
      // A limited-edition listing must not expose an edition that a
      // direct public edition read would hide (upcoming/closed).
      .where(eb => eb.or([
        eb('listing.listing_type', '!=', 'limited_edition'),
        eb('edition.status', 'in', [...PUBLIC_EDITION_STATUSES]),
      ]))
    if (kind) query = query.where('listing.listing_type', '=', kind)
    if (rarity) query = query.where('listing.rarity', '=', rarity)
    if (distribution) query = query.where('listing.distribution_model', '=', distribution)
    if (characterId) query = query.where('listing.character_id', '=', characterId)
    if (after) {
      query = query.where(eb =>
        eb.or([
          eb('listing.created_at', '<', after.createdAt),
          eb.and([
            eb('listing.created_at', '=', after.createdAt),
            eb('listing.listing_id', '>', after.id),
          ]),
        ]),
      )
    }
    const rows = await query
      .orderBy('listing.created_at', 'desc')
      .orderBy('listing.listing_id', 'asc')
      .limit(limit + 1)
      .execute()
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    return {
      items: page.map(row => listingDto(row as unknown as ListingRow, listingTarget(row as any))),
      nextCursor: hasMore
        ? encodeCursor(page.at(-1)!.created_at, page.at(-1)!.listing_id)
        : null,
      hasMore,
    }
  }

  async getListing(listingIdInput: unknown): Promise<MarketplaceListing> {
    const listingId = requiredUuid(listingIdInput, 'listingId')
    const row = await this.loadListingRow(this.exec, listingId)
    if (!row || !(PUBLIC_LISTING_STATUSES as readonly string[]).includes(row.status)) {
      fail('NOT_FOUND', 'Marketplace listing not found')
    }
    if (row.listing_type === 'accessory' && !this.publicAccessoryListing(row as any)) {
      fail('NOT_FOUND', 'Marketplace listing not found')
    }
    if (row.listing_type === 'limited_edition'
      && !(PUBLIC_EDITION_STATUSES as readonly string[]).includes((row as any).edition_status)) {
      fail('NOT_FOUND', 'Marketplace listing not found')
    }
    return listingDto(row, listingTarget(row as unknown as Record<string, any>))
  }

  private publicAccessoryListing(row: Record<string, any>): boolean {
    return row.distribution_model === 'open'
      && row.accessory_active === true
      && row.accessory_distribution === 'open'
      && isP0AccessoryItem({
        item_id: '', name: '', slot: '', rarity: '', icon_key: '', character_id: null,
        access: row.item_access, item_type: row.item_item_type, active: row.item_active,
        wearable: row.item_wearable, revoked_at: row.item_revoked_at,
      })
  }

  /** Admin create response: the row just created, whatever its status. */
  private async listingById(listingId: string): Promise<MarketplaceListing> {
    const row = await this.loadListingRow(this.exec, listingId)
    if (!row) fail('NOT_FOUND', 'Marketplace listing not found')
    return listingDto(row, listingTarget(row as unknown as Record<string, any>), {includePrice: true})
  }

  async listEditions(input: {cursor?: unknown; limit?: unknown; characterId?: unknown; status?: unknown} = {}) {
    const limit = pageLimit(input.limit)
    const after = decodeCursor(input.cursor)
    const characterId = input.characterId === undefined || input.characterId === null || input.characterId === ''
      ? null
      : requiredCharacterId(input.characterId, 'characterId')
    void input.status // public statuses are forced, never caller-chosen
    let query = this.exec
      .selectFrom('greenfield_moliboo_marketplace_editions as edition')
      .leftJoin('greenfield_moliboo_characters as character', 'character.character_id', 'edition.character_id')
      .selectAll('edition')
      .select([
        'character.character_number as character_number',
        'character.character_key as character_key',
        'character.display_name as character_display_name',
        'character.family_id as character_family_id',
        'character.series as character_series',
      ])
    query = query.where('edition.status', 'in', [...PUBLIC_EDITION_STATUSES])
    if (characterId) query = query.where('edition.character_id', '=', characterId)
    if (after) {
      query = query.where(eb =>
        eb.or([
          eb('edition.created_at', '<', after.createdAt),
          eb.and([
            eb('edition.created_at', '=', after.createdAt),
            eb('edition.edition_id', '>', after.id),
          ]),
        ]),
      )
    }
    const rows = await query
      .orderBy('edition.created_at', 'desc')
      .orderBy('edition.edition_id', 'asc')
      .limit(limit + 1)
      .execute()
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    return {
      items: page.map(row => editionDto(row as unknown as EditionRow, characterRowFrom(row as any))),
      nextCursor: hasMore ? encodeCursor(page.at(-1)!.created_at, page.at(-1)!.edition_id) : null,
      hasMore,
    }
  }

  async getEdition(editionIdInput: unknown): Promise<MarketplaceEdition> {
    const editionId = requiredUuid(editionIdInput, 'editionId')
    const row = await this.exec
      .selectFrom('greenfield_moliboo_marketplace_editions as edition')
      .leftJoin('greenfield_moliboo_characters as character', 'character.character_id', 'edition.character_id')
      .selectAll('edition')
      .select([
        'character.character_number as character_number',
        'character.character_key as character_key',
        'character.display_name as character_display_name',
        'character.family_id as character_family_id',
        'character.series as character_series',
      ])
      .where('edition.edition_id', '=', editionId)
      .executeTakeFirst()
    if (!row || !(PUBLIC_EDITION_STATUSES as readonly string[]).includes((row as any).status)) {
      fail('NOT_FOUND', 'Marketplace edition not found')
    }
    return editionDto(row as unknown as EditionRow, characterRowFrom(row as any))
  }

  private async editionById(editionId: string): Promise<MarketplaceEdition> {
    const row = await this.exec
      .selectFrom('greenfield_moliboo_marketplace_editions as edition')
      .leftJoin('greenfield_moliboo_characters as character', 'character.character_id', 'edition.character_id')
      .selectAll('edition')
      .select([
        'character.character_number as character_number',
        'character.character_key as character_key',
        'character.display_name as character_display_name',
        'character.family_id as character_family_id',
        'character.series as character_series',
      ])
      .where('edition.edition_id', '=', editionId)
      .executeTakeFirst()
    if (!row) fail('NOT_FOUND', 'Marketplace edition not found')
    return editionDto(row as unknown as EditionRow, characterRowFrom(row as any))
  }

  async listAccessories(input: {cursor?: unknown; limit?: unknown} = {}) {
    const limit = pageLimit(input.limit)
    const after = decodeCursor(input.cursor)
    let query = this.exec
      .selectFrom('greenfield_moliboo_marketplace_accessories as accessory')
      .innerJoin('greenfield_moliboo_items as item', 'item.item_id', 'accessory.item_id')
      .selectAll('accessory')
      .select([
        'item.name as item_name',
        'item.slot as item_slot',
        'item.rarity as item_rarity',
        'item.icon_key as item_icon_key',
        'item.access as item_access',
        'item.item_type as item_item_type',
        'item.active as item_active',
        'item.wearable as item_wearable',
        'item.revoked_at as item_revoked_at',
      ])
      .where('accessory.active', '=', true)
      .where('accessory.distribution_model', '=', 'open')
      .where('item.item_type', '=', 'cosmetic')
      .where('item.access', '=', 'free')
      .where('item.active', '=', true)
      .where('item.wearable', '=', true)
      .where('item.revoked_at', 'is', null)
    if (after) {
      query = query.where(eb =>
        eb.or([
          eb('accessory.created_at', '<', after.createdAt),
          eb.and([
            eb('accessory.created_at', '=', after.createdAt),
            eb('accessory.accessory_id', '>', after.id),
          ]),
        ]),
      )
    }
    const rows = await query
      .orderBy('accessory.created_at', 'desc')
      .orderBy('accessory.accessory_id', 'asc')
      .limit(limit + 1)
      .execute()
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    return {
      items: page.map(row =>
        accessoryDto(row as unknown as AccessoryRow, {
          item_id: row.item_id,
          name: (row as any).item_name,
          slot: (row as any).item_slot,
          rarity: (row as any).item_rarity,
          access: (row as any).item_access,
          icon_key: (row as any).item_icon_key,
          item_type: (row as any).item_item_type,
          character_id: null,
          active: (row as any).item_active,
          wearable: (row as any).item_wearable,
          revoked_at: (row as any).item_revoked_at,
        }),
      ),
      nextCursor: hasMore ? encodeCursor(page.at(-1)!.created_at, page.at(-1)!.accessory_id) : null,
      hasMore,
    }
  }

  async getAccessory(accessoryIdInput: unknown): Promise<MarketplaceAccessory> {
    const accessoryId = requiredUuid(accessoryIdInput, 'accessoryId')
    const row = await this.loadAccessoryRow(this.exec, accessoryId)
    if (!row || !row.accessory.active || row.accessory.distribution_model !== 'open'
      || !isP0AccessoryItem(row.item)) {
      fail('NOT_FOUND', 'Marketplace accessory not found')
    }
    return accessoryDto(row.accessory, row.item)
  }

  /**
   * Read-only P0 wardrobe catalogue over the server rows that already
   * exist: active, wearable, unrevoked cosmetics whose access is free or
   * earnable (migration 083 seed truth: 36 free + 27 earnable). Premium
   * rows, character rows, buffs, skills and quests-as-goods are excluded
   * by construction; the #720 district wardrobe is not in the server
   * catalogue and is not represented here until real rows exist.
   *
   * No prices, supply, rarity, checkout or grant: free means usable
   * without an inventory row, earnable names its direct exact-piece quest
   * (never a surprise pool), and owned appears only for the authenticated
   * caller's own unrevoked inventory.
   */
  async wardrobeCatalogue(
    accountId: string | null,
    input: {slot?: unknown; family?: unknown; access?: unknown} = {},
  ) {
    const slot = input.slot === undefined || input.slot === null || input.slot === ''
      ? null : requiredEnum(input.slot, 'slot', SLOTS)
    const access = input.access === undefined || input.access === null || input.access === ''
      ? null : requiredEnum(input.access, 'access', ['free', 'earnable'] as const)
    const family = input.family === undefined || input.family === null || input.family === ''
      ? null : requiredText(input.family, 'family', 64)
    const rows = await sql<{
      item_id: string; name: string; slot: string; access: MolibooWardrobeAccess
      family: string | null; set_id: string | null; icon_key: string; palette: string[]
    }>`
      SELECT item_id, name, slot, access, family, set_id, icon_key, palette
      FROM greenfield_moliboo_items
      WHERE active AND wearable AND revoked_at IS NULL
        AND item_type = 'cosmetic' AND access IN ('free', 'earnable')
        AND (${slot}::text IS NULL OR slot = ${slot})
        AND (${access}::text IS NULL OR access = ${access})
        AND (${family}::text IS NULL OR family = ${family})
      ORDER BY sort_order, item_id`.execute(this.exec)
    const quests = await sql<{quest_id: string; reward: any}>`
      SELECT quest_id, reward FROM greenfield_moliboo_quests
      WHERE active AND reward->>'type' = 'item'
      ORDER BY sort_order, quest_id`.execute(this.exec)
    const unlockQuest = new Map<string, string>()
    for (const quest of quests.rows) {
      const itemId = quest.reward?.itemId
      if (typeof itemId === 'string' && !unlockQuest.has(itemId)) unlockQuest.set(itemId, quest.quest_id)
    }
    const owned = new Set<string>()
    if (accountId) {
      const inventory = await sql<{item_id: string}>`
        SELECT item_id FROM greenfield_moliboo_inventory
        WHERE account_id = ${accountId} AND revoked_at IS NULL`.execute(this.exec)
      for (const row of inventory.rows) owned.add(row.item_id)
    }
    return {
      schema: MOLIBOO_WARDROBE_CATALOGUE_SCHEMA,
      items: rows.rows.map(row => buildMolibooWardrobeCatalogueItem({
        itemId: row.item_id,
        name: row.name,
        slot: row.slot,
        family: row.family,
        setId: row.set_id,
        iconKey: row.icon_key,
        palette: Array.isArray(row.palette) ? row.palette : [],
        access: row.access,
        owned: owned.has(row.item_id),
        unlockQuestId: unlockQuest.get(row.item_id) ?? null,
      })),
    }
  }

  // ---- admin catalogue management ----

  async createEdition(_adminAccountId: string, input: unknown): Promise<MarketplaceEdition> {
    const body = object(input, 'body')
    rejectUnknown(body, ['characterId', 'name', 'distributionModel', 'rarity', 'supplyTotal', 'status'])
    const characterId = requiredCharacterId(body.characterId, 'characterId')
    const name = requiredText(body.name, 'name', 80)
    const distributionModel = requiredEnum(body.distributionModel, 'distributionModel', DISTRIBUTION_MODELS)
    const rarity = requiredEnum(body.rarity, 'rarity', RARITIES)
    const supplyTotal = optionalInteger(body.supplyTotal, 'supplyTotal', 1, 10000)
    if (supplyTotal === null) fail('VALIDATION_FAILED', 'supplyTotal is required')
    const status = optionalEnum(body.status, 'status', EDITION_STATUSES) ?? 'active'
    const character = await this.requireCharacter(this.exec, characterId)
    const now = new Date()
    const editionId = uuidv7()
    await this.exec
      .insertInto('greenfield_moliboo_marketplace_editions')
      .values({
        edition_id: editionId,
        registry_id: newEditionRegistryId(),
        character_id: characterId,
        name,
        distribution_model: distributionModel,
        rarity,
        supply_total: supplyTotal,
        claimed_count: 0,
        status,
        created_at: now,
        updated_at: now,
      })
      .execute()
    return this.editionById(editionId)
  }

  async createAccessory(_adminAccountId: string, input: unknown): Promise<MarketplaceAccessory> {
    const body = object(input, 'body')
    rejectUnknown(body, ['itemId', 'sku', 'priceAmountMinor', 'priceCurrency', 'distributionModel'])
    const itemId = body.itemId
    if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) fail('VALIDATION_FAILED', 'itemId is invalid')
    const sku = body.sku
    if (typeof sku !== 'string' || !SLUG.test(sku)) fail('VALIDATION_FAILED', 'sku is invalid')
    const priceAmountMinor = optionalInteger(body.priceAmountMinor, 'priceAmountMinor', 0, 100000000)
    const priceCurrency = body.priceCurrency === undefined || body.priceCurrency === null || body.priceCurrency === ''
      ? 'GBP'
      : body.priceCurrency
    if (typeof priceCurrency !== 'string' || !CURRENCY.test(priceCurrency)) {
      fail('VALIDATION_FAILED', 'priceCurrency is invalid')
    }
    const distributionModel = requiredEnum(body.distributionModel, 'distributionModel', DISTRIBUTION_MODELS)
    const item = await this.exec
      .selectFrom('greenfield_moliboo_items')
      .selectAll()
      .where('item_id', '=', itemId)
      .executeTakeFirst()
    if (!item) fail('NOT_FOUND', 'Moliboo item not found')
    requireP0AccessoryItem(item as unknown as ItemRow)
    // Accessory supply/windows are not enforced anywhere, so a limited or
    // one-of-one label would be a claim the registry cannot prove.
    if (distributionModel !== 'open') {
      fail('VALIDATION_FAILED', 'Accessories are open distribution only; limited accessory supply is not enforced')
    }
    const now = new Date()
    const accessoryId = uuidv7()
    try {
      await this.exec
        .insertInto('greenfield_moliboo_marketplace_accessories')
        .values({
          accessory_id: accessoryId,
          item_id: itemId,
          sku,
          price_amount_minor: priceAmountMinor,
          price_currency: priceCurrency,
          distribution_model: distributionModel,
          active: true,
          created_at: now,
          updated_at: now,
        })
        .execute()
    } catch (error) {
      if (isUniqueViolation(error)) fail('CONFLICT', 'An accessory already exists for this item or sku')
      throw error
    }
    const created = await this.loadAccessoryRow(this.exec, accessoryId)
    if (!created) fail('NOT_FOUND', 'Marketplace accessory not found')
    return accessoryDto(created.accessory, created.item, {includePrice: true})
  }

  async createListing(_adminAccountId: string, input: unknown): Promise<MarketplaceListing> {
    const body = object(input, 'body')
    rejectUnknown(body, [
      'listingType', 'characterId', 'creatorCharacterId', 'editionId', 'accessoryId',
      'priceAmountMinor', 'priceCurrency', 'distributionModel', 'rarity', 'supplyTotal', 'status',
    ])
    const listingType = requiredEnum(body.listingType, 'listingType', LISTING_TYPES) as ListingType
    const priceAmountMinor = optionalInteger(body.priceAmountMinor, 'priceAmountMinor', 0, 100000000)
    const priceCurrency = body.priceCurrency === undefined || body.priceCurrency === null || body.priceCurrency === ''
      ? 'GBP'
      : body.priceCurrency
    if (typeof priceCurrency !== 'string' || !CURRENCY.test(priceCurrency)) {
      fail('VALIDATION_FAILED', 'priceCurrency is invalid')
    }
    const distributionModel = requiredEnum(body.distributionModel, 'distributionModel', DISTRIBUTION_MODELS)
    const rarity = optionalEnum(body.rarity, 'rarity', RARITIES) as Rarity | null
    const status = optionalEnum(body.status, 'status', LISTING_STATUSES) ?? 'active'
    let characterId: string | null = null
    let creatorCharacterId: string | null = null
    let editionId: string | null = null
    let accessoryId: string | null = null
    let supplyTotal: number | null = null
    if (listingType === 'adoption') {
      characterId = requiredCharacterId(body.characterId, 'characterId')
      await this.requireCharacter(this.exec, characterId)
    } else if (listingType === 'creator') {
      creatorCharacterId = requiredUuid(body.creatorCharacterId, 'creatorCharacterId')
      const creator = await this.requireCreatorCharacter(this.exec, creatorCharacterId)
      if (creator.status !== 'approved') {
        fail('VALIDATION_FAILED', 'Only approved Creator characters can be listed')
      }
    } else if (listingType === 'limited_edition') {
      editionId = requiredUuid(body.editionId, 'editionId')
      const edition = await this.exec
        .selectFrom('greenfield_moliboo_marketplace_editions')
        .selectAll()
        .where('edition_id', '=', editionId)
        .executeTakeFirst()
      if (!edition) fail('NOT_FOUND', 'Marketplace edition not found')
      supplyTotal = (edition as unknown as EditionRow).supply_total
      const requestedSupply = optionalInteger(body.supplyTotal, 'supplyTotal', 1, 10000)
      if (requestedSupply !== null && requestedSupply !== supplyTotal) {
        fail('VALIDATION_FAILED', 'supplyTotal must match the edition supply_total')
      }
    } else {
      accessoryId = requiredUuid(body.accessoryId, 'accessoryId')
      const accessory = await this.loadAccessoryRow(this.exec, accessoryId)
      if (!accessory) fail('NOT_FOUND', 'Marketplace accessory not found')
      requireP0AccessoryItem(accessory.item)
      if (!accessory.accessory.active || accessory.accessory.distribution_model !== 'open'
        || distributionModel !== 'open') {
        fail('VALIDATION_FAILED', 'Accessory listings are open distribution only; limited accessory supply is not enforced')
      }
    }
    if (listingType !== 'limited_edition' && body.supplyTotal !== undefined && body.supplyTotal !== null) {
      fail('VALIDATION_FAILED', 'supplyTotal only applies to limited-edition listings')
    }
    const now = new Date()
    const listingId = uuidv7()
    await this.exec
      .insertInto('greenfield_moliboo_marketplace_listings')
      .values({
        listing_id: listingId,
        listing_type: listingType,
        status,
        character_id: characterId,
        creator_character_id: creatorCharacterId,
        edition_id: editionId,
        accessory_id: accessoryId,
        price_amount_minor: priceAmountMinor,
        price_currency: priceCurrency,
        distribution_model: distributionModel,
        rarity,
        supply_total: supplyTotal,
        supply_claimed: 0,
        created_at: now,
        updated_at: now,
      })
      .execute()
    return this.listingById(listingId)
  }

  // ---- creator characters ----

  async createCreatorCharacter(accountId: string, input: unknown): Promise<MarketplaceCreatorCharacter> {
    const body = object(input, 'body')
    rejectUnknown(body, ['name', 'description', 'personality'])
    const name = requiredText(body.name, 'name', 80)
    const description = optionalText(body.description, 'description', 1000)
    const personality = body.personality
    if (!personality || typeof personality !== 'object' || Array.isArray(personality)) {
      fail('VALIDATION_FAILED', 'personality must be an object')
    }
    const now = new Date()
    const creatorCharacterId = uuidv7()
    await this.exec
      .insertInto('greenfield_moliboo_creator_characters')
      .values({
        creator_character_id: creatorCharacterId,
        registry_id: newCreatorRegistryId(),
        creator_account_id: accountId,
        name,
        description,
        personality: sql`${JSON.stringify(personality)}::jsonb`,
        status: 'submitted',
        review_note: null,
        reviewed_by: null,
        reviewed_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
    return creatorCharacterDto(await this.requireCreatorCharacter(this.exec, creatorCharacterId))
  }

  async listMyCreatorCharacters(accountId: string): Promise<{items: MarketplaceCreatorCharacter[]}> {
    const rows = await this.exec
      .selectFrom('greenfield_moliboo_creator_characters')
      .selectAll()
      .where('creator_account_id', '=', accountId)
      .orderBy('created_at', 'desc')
      .execute()
    return {items: (rows as unknown as CreatorCharacterRow[]).map(creatorCharacterDto)}
  }

  async submitCreatorCharacter(accountId: string, creatorCharacterIdInput: unknown): Promise<MarketplaceCreatorCharacter> {
    const creatorCharacterId = requiredUuid(creatorCharacterIdInput, 'creatorCharacterId')
    const row = await this.requireCreatorCharacter(this.exec, creatorCharacterId)
    if (row.creator_account_id !== accountId) fail('NOT_FOUND', 'Creator character not found')
    if (row.status !== 'draft') fail('CONFLICT', `Only a draft Creator character can be submitted (status is ${row.status})`)
    await this.exec
      .updateTable('greenfield_moliboo_creator_characters')
      .set({status: 'submitted', updated_at: new Date()})
      .where('creator_character_id', '=', creatorCharacterId)
      .where('status', '=', 'draft')
      .execute()
    return creatorCharacterDto(await this.requireCreatorCharacter(this.exec, creatorCharacterId))
  }

  async listCreatorQueue(input: {status?: unknown} = {}): Promise<{items: MarketplaceCreatorCharacter[]}> {
    const status = optionalEnum(input.status, 'status', ['draft', 'submitted', 'approved', 'rejected', 'published'])
    let query = this.exec.selectFrom('greenfield_moliboo_creator_characters').selectAll()
    if (status) query = query.where('status', '=', status)
    const rows = await query.orderBy('created_at', 'asc').execute()
    return {items: (rows as unknown as CreatorCharacterRow[]).map(creatorCharacterDto)}
  }

  async reviewCreatorCharacter(
    adminAccountId: string,
    creatorCharacterIdInput: unknown,
    input: unknown,
  ): Promise<{creatorCharacter: MarketplaceCreatorCharacter; creationCertificate: MarketplaceCertificate | null}> {
    const creatorCharacterId = requiredUuid(creatorCharacterIdInput, 'creatorCharacterId')
    const body = object(input, 'body')
    rejectUnknown(body, ['decision', 'note'])
    const decision = requiredEnum(body.decision, 'decision', ['approve', 'reject'])
    const note = optionalText(body.note, 'note', 1000)
    if (decision === 'reject' && !note) fail('VALIDATION_FAILED', 'A rejection reason is required')
    const now = new Date()
    const result = await this.db.transaction().execute(async trx => {
      const row = await trx
        .selectFrom('greenfield_moliboo_creator_characters')
        .selectAll()
        .where('creator_character_id', '=', creatorCharacterId)
        .forUpdate()
        .executeTakeFirst()
      if (!row) fail('NOT_FOUND', 'Creator character not found')
      const current = row as unknown as CreatorCharacterRow
      if (current.status !== 'submitted') {
        fail('CONFLICT', `Only a submitted Creator character can be reviewed (status is ${current.status})`)
      }
      const status = decision === 'approve' ? 'approved' : 'rejected'
      await trx
        .updateTable('greenfield_moliboo_creator_characters')
        .set({status, review_note: note, reviewed_by: adminAccountId, reviewed_at: now, updated_at: now})
        .where('creator_character_id', '=', creatorCharacterId)
        .where('status', '=', 'submitted')
        .execute()
      let creationCertificate: MarketplaceCertificate | null = null
      if (decision === 'approve') {
        // Approval mints the Creator certificate (master doc §4.4): it
        // records design origin and attribution. It does NOT make the
        // character official and it is not a marketplace listing.
        const certificateRegistryId = newCertificateRegistryId()
        const certificateId = uuidv7()
        const statement = buildMarketplaceCertificateStatement({
          certificateRegistryId,
          certificateType: 'creation',
          subjectId: creatorCharacterId,
          subjectRegistryId: current.registry_id,
          issuedAt: now,
        })
        await trx
          .insertInto('greenfield_moliboo_marketplace_certificates')
          .values({
            certificate_id: certificateId,
            registry_id: certificateRegistryId,
            certificate_type: 'creation',
            adoption_id: null,
            edition_copy_id: null,
            creator_character_id: creatorCharacterId,
            subject_registry_id: current.registry_id,
            immutable_hash: marketplaceCertificateStatementHash(statement),
            signature: null,
            signature_key_id: null,
            signature_state: 'unsigned',
            issued_at: now,
            created_at: now,
            updated_at: now,
          })
          .execute()
        const created = await trx
          .selectFrom('greenfield_moliboo_marketplace_certificates')
          .selectAll()
          .where('certificate_id', '=', certificateId)
          .executeTakeFirstOrThrow()
        creationCertificate = certificateDto(created as unknown as CertificateRow)
      }
      const updated = await trx
        .selectFrom('greenfield_moliboo_creator_characters')
        .selectAll()
        .where('creator_character_id', '=', creatorCharacterId)
        .executeTakeFirstOrThrow()
      return {creatorCharacter: creatorCharacterDto(updated as unknown as CreatorCharacterRow), creationCertificate}
    })
    return result
  }

  // ---- adoption ----

  /**
   * Adopt a listed Moliboo. Free listings complete; priced listings
   * refuse with 409 PURCHASE_NOT_AVAILABLE — there is no payment path
   * and this method never charges, never records a transaction, and
   * never touches a wallet.
   */
  async adopt(accountId: string, input: unknown): Promise<MarketplaceAdoption> {
    const body = object(input, 'body')
    rejectUnknown(body, ['listingId'])
    const rawListingId = body.listingId
    if (typeof rawListingId === 'string' && rawListingId.startsWith('MLB-GEN-')) {
      fail(
        'VALIDATION_FAILED',
        'A Personal Genesis companion is non-transferable and can never be adopted',
      )
    }
    const listingId = requiredUuid(rawListingId, 'listingId')
    const now = new Date()
    const adoptionId = uuidv7()
    const certificateId = uuidv7()
    const certificateRegistryId = newCertificateRegistryId()

    const adopted = await this.db.transaction().execute(async trx => {
      const listing = await trx
        .selectFrom('greenfield_moliboo_marketplace_listings')
        .selectAll()
        .where('listing_id', '=', listingId)
        .forUpdate()
        .executeTakeFirst()
      if (!listing) fail('NOT_FOUND', 'Marketplace listing not found')
      const listingRow = listing as unknown as ListingRow
      if (listingRow.status !== 'active') fail('CONFLICT', `Listing is not active (status is ${listingRow.status})`)
      if (listingRow.price_amount_minor !== null && listingRow.price_amount_minor > 0) {
        fail('PURCHASE_NOT_AVAILABLE', PURCHASE_NOT_AVAILABLE_MESSAGE)
      }
      if (listingRow.listing_type === 'accessory') {
        fail('VALIDATION_FAILED', 'Accessory listings use the accessory acquire endpoint')
      }

      let certificateType: MarketplaceCertificateType = 'adoption'
      let subjectRegistryId: string
      let subjectId: string
      let characterId: string | null = null
      let creatorCharacterId: string | null = null
      let editionCopyId: string | null = null
      let editionNumber: number | null = null
      // The character whose item is granted (for limited editions the
      // adoption row itself references only the copy — the CHECK requires
      // exactly one target — so this stays separate from characterId).
      let grantCharacterId: string | null = null
      let target: Record<string, unknown> | null = null

      if (listingRow.listing_type === 'adoption') {
        characterId = listingRow.character_id!
        subjectRegistryId = characterId
        subjectId = adoptionId
        grantCharacterId = characterId
        const existing = await trx
          .selectFrom('greenfield_moliboo_marketplace_adoptions')
          .select('adoption_id')
          .where('account_id', '=', accountId)
          .where('character_id', '=', characterId)
          .executeTakeFirst()
        if (existing) fail('CONFLICT', 'You have already adopted this Moliboo')
        const character = await this.requireCharacter(trx, characterId)
        target = {kind: 'character', ...characterSummary(character)}
      } else if (listingRow.listing_type === 'creator') {
        creatorCharacterId = listingRow.creator_character_id!
        const creator = await this.requireCreatorCharacter(trx, creatorCharacterId)
        if (creator.status !== 'approved') {
          fail('CONFLICT', 'This Creator character is no longer approved for the marketplace')
        }
        subjectRegistryId = creator.registry_id
        subjectId = adoptionId
        const existing = await trx
          .selectFrom('greenfield_moliboo_marketplace_adoptions')
          .select('adoption_id')
          .where('account_id', '=', accountId)
          .where('creator_character_id', '=', creatorCharacterId)
          .executeTakeFirst()
        if (existing) fail('CONFLICT', 'You have already adopted this Creator Moliboo')
        target = {
          kind: 'creator',
          creatorCharacterId: creator.creator_character_id,
          registryId: creator.registry_id,
          name: creator.name,
        }
      } else {
        // limited_edition — claim the next number atomically.
        certificateType = 'limited_edition'
        const editionId = listingRow.edition_id!
        await sql`SELECT pg_advisory_xact_lock(hashtext(${'moliboo-marketplace-edition:' + editionId})::bigint)`.execute(trx)
        const edition = await trx
          .selectFrom('greenfield_moliboo_marketplace_editions')
          .selectAll()
          .where('edition_id', '=', editionId)
          .forUpdate()
          .executeTakeFirst()
        if (!edition) fail('NOT_FOUND', 'Marketplace edition not found')
        const editionRow = edition as unknown as EditionRow
        if (editionRow.status !== 'active') fail('CONFLICT', `Edition is not active (status is ${editionRow.status})`)
        if (editionRow.claimed_count >= editionRow.supply_total) {
          fail('CONFLICT', 'This limited edition is sold out')
        }
        const owned = await trx
          .selectFrom('greenfield_moliboo_marketplace_edition_copies')
          .select('copy_id')
          .where('edition_id', '=', editionId)
          .where('holder_account_id', '=', accountId)
          .executeTakeFirst()
        if (owned) fail('CONFLICT', 'You already hold a copy of this limited edition')
        editionNumber = editionRow.claimed_count + 1
        const copyId = uuidv7()
        await trx
          .insertInto('greenfield_moliboo_marketplace_edition_copies')
          .values({
            copy_id: copyId,
            edition_id: editionId,
            edition_number: editionNumber,
            holder_account_id: accountId,
            listing_id: listingId,
            adopted_at: now,
            created_at: now,
          })
          .execute()
        editionCopyId = copyId
        subjectRegistryId = editionRow.registry_id
        subjectId = copyId
        grantCharacterId = editionRow.character_id
        const character = await this.requireCharacter(trx, editionRow.character_id)
        target = {
          kind: 'edition',
          editionId,
          registryId: editionRow.registry_id,
          name: editionRow.name,
          character: characterSummary(character),
          editionNumber,
          supplyTotal: editionRow.supply_total,
        }
        const nextClaimed = editionRow.claimed_count + 1
        await trx
          .updateTable('greenfield_moliboo_marketplace_editions')
          .set({
            claimed_count: nextClaimed,
            status: nextClaimed >= editionRow.supply_total ? 'sold_out' : 'active',
            updated_at: now,
          })
          .where('edition_id', '=', editionId)
          .execute()
        const nextSupplyClaimed = listingRow.supply_claimed + 1
        await trx
          .updateTable('greenfield_moliboo_marketplace_listings')
          .set({
            supply_claimed: nextSupplyClaimed,
            status: listingRow.supply_total !== null && nextSupplyClaimed >= listingRow.supply_total
              ? 'sold_out'
              : 'active',
            updated_at: now,
          })
          .where('listing_id', '=', listingId)
          .execute()
      }

      // Certificate first (its adoption FK is deferred to COMMIT), then
      // the adoption that references it. The hash covers immutable
      // fields only; the signature stays NULL until a signing ceremony.
      const statement = buildMarketplaceCertificateStatement({
        certificateRegistryId,
        certificateType,
        subjectId,
        subjectRegistryId,
        issuedAt: now,
      })
      await trx
        .insertInto('greenfield_moliboo_marketplace_certificates')
        .values({
          certificate_id: certificateId,
          registry_id: certificateRegistryId,
          certificate_type: certificateType,
          adoption_id: certificateType === 'limited_edition' ? null : adoptionId,
          edition_copy_id: editionCopyId,
          creator_character_id: null,
          subject_registry_id: subjectRegistryId,
          immutable_hash: marketplaceCertificateStatementHash(statement),
          signature: null,
          signature_key_id: null,
          signature_state: 'unsigned',
          issued_at: now,
          created_at: now,
          updated_at: now,
        })
        .execute()
      await trx
        .insertInto('greenfield_moliboo_marketplace_adoptions')
        .values({
          adoption_id: adoptionId,
          account_id: accountId,
          character_id: characterId,
          creator_character_id: creatorCharacterId,
          edition_copy_id: editionCopyId,
          listing_id: listingId,
          certificate_id: certificateId,
          adopted_at: now,
          created_at: now,
          updated_at: now,
        })
        .execute()
      // First provenance entry: from NULL = first issue.
      await trx
        .insertInto('greenfield_moliboo_marketplace_transfers')
        .values({
          transfer_id: uuidv7(),
          adoption_id: editionCopyId ? null : adoptionId,
          edition_copy_id: editionCopyId,
          from_account_id: null,
          to_account_id: accountId,
          reason: certificateType === 'limited_edition' ? 'limited-edition adoption' : 'adoption',
          transferred_at: now,
        })
        .execute()
      // Grant the character item (when one exists) so the adopted
      // character can be equipped through the existing outfit endpoint.
      if (grantCharacterId) await this.grantCharacterItem(trx, accountId, grantCharacterId, adoptionId)
      const adoption = await trx
        .selectFrom('greenfield_moliboo_marketplace_adoptions')
        .selectAll()
        .where('adoption_id', '=', adoptionId)
        .executeTakeFirstOrThrow()
      const certificate = await trx
        .selectFrom('greenfield_moliboo_marketplace_certificates')
        .selectAll()
        .where('certificate_id', '=', certificateId)
        .executeTakeFirstOrThrow()
      return adoptionDto(
        adoption as unknown as AdoptionRow,
        certificate as unknown as CertificateRow,
        editionNumber,
        target,
      )
    })
    return adopted
  }

  async listMyAdoptions(accountId: string): Promise<{items: MarketplaceAdoption[]}> {
    const rows = await this.exec
      .selectFrom('greenfield_moliboo_marketplace_adoptions as adoption')
      .innerJoin(
        'greenfield_moliboo_marketplace_certificates as certificate',
        'certificate.certificate_id',
        'adoption.certificate_id',
      )
      .leftJoin(
        'greenfield_moliboo_marketplace_edition_copies as copy',
        'copy.copy_id',
        'adoption.edition_copy_id',
      )
      .leftJoin('greenfield_moliboo_characters as character', 'character.character_id', 'adoption.character_id')
      .leftJoin(
        'greenfield_moliboo_creator_characters as creator',
        'creator.creator_character_id',
        'adoption.creator_character_id',
      )
      .leftJoin(
        'greenfield_moliboo_marketplace_editions as edition',
        'edition.edition_id',
        'copy.edition_id',
      )
      .leftJoin(
        'greenfield_moliboo_characters as edition_character',
        'edition_character.character_id',
        'edition.character_id',
      )
      .selectAll('adoption')
      .select([
        'certificate.registry_id as certificate_registry_id',
        'certificate.certificate_type as certificate_type',
        'certificate.subject_registry_id as certificate_subject_registry_id',
        'certificate.immutable_hash as certificate_hash',
        'certificate.signature_state as certificate_signature_state',
        'certificate.signature_key_id as certificate_signature_key_id',
        'certificate.issued_at as certificate_issued_at',
        'copy.edition_id as copy_edition_id',
        'copy.edition_number as copy_edition_number',
        'character.character_number as character_number',
        'character.character_key as character_key',
        'character.display_name as character_display_name',
        'character.family_id as character_family_id',
        'character.series as character_series',
        'creator.registry_id as creator_registry_id',
        'creator.name as creator_name',
        'edition.registry_id as edition_registry_id',
        'edition.name as edition_name',
        'edition_character.character_id as edition_character_id',
        'edition_character.character_number as edition_character_number',
        'edition_character.character_key as edition_character_key',
        'edition_character.display_name as edition_character_display_name',
        'edition_character.family_id as edition_character_family_id',
        'edition_character.series as edition_character_series',
      ])
      .where('adoption.account_id', '=', accountId)
      .orderBy('adoption.adopted_at', 'desc')
      .execute()
    return {
      items: rows.map(row => {
        const adoption = row as unknown as AdoptionRow
        const certificate: CertificateRow = {
          certificate_id: adoption.certificate_id,
          registry_id: (row as any).certificate_registry_id,
          certificate_type: (row as any).certificate_type,
          adoption_id: adoption.edition_copy_id ? null : adoption.adoption_id,
          edition_copy_id: adoption.edition_copy_id,
          creator_character_id: adoption.creator_character_id,
          subject_registry_id: (row as any).certificate_subject_registry_id,
          immutable_hash: (row as any).certificate_hash,
          signature: null,
          signature_key_id: (row as any).certificate_signature_key_id,
          signature_state: (row as any).certificate_signature_state,
          issued_at: (row as any).certificate_issued_at,
          verified_at: null,
          created_at: adoption.created_at,
          updated_at: adoption.updated_at,
        }
        let target: Record<string, unknown> | null = null
        if (adoption.character_id && !adoption.edition_copy_id) {
          target = {kind: 'character', ...characterSummary(characterRowFrom(row as any))}
        } else if (adoption.creator_character_id) {
          target = {
            kind: 'creator',
            creatorCharacterId: adoption.creator_character_id,
            registryId: (row as any).creator_registry_id,
            name: (row as any).creator_name,
          }
        } else if (adoption.edition_copy_id) {
          target = {
            kind: 'edition',
            editionId: (row as any).copy_edition_id,
            registryId: (row as any).edition_registry_id,
            name: (row as any).edition_name,
            editionNumber: (row as any).copy_edition_number,
            character: (row as any).edition_character_id
              ? {
                  characterId: (row as any).edition_character_id,
                  number: (row as any).edition_character_number,
                  key: (row as any).edition_character_key,
                  name: (row as any).edition_character_display_name,
                  familyId: (row as any).edition_character_family_id,
                  series: (row as any).edition_character_series,
                }
              : null,
          }
        }
        return adoptionDto(adoption, certificate, (row as any).copy_edition_number ?? null, target)
      }),
    }
  }

  // ---- accessories (owned) ----

  async listMyAccessories(accountId: string): Promise<{items: MarketplaceAccessoryOwnership[]}> {
    const rows = await this.exec
      .selectFrom('greenfield_moliboo_marketplace_accessory_ownership as ownership')
      .innerJoin(
        'greenfield_moliboo_marketplace_accessories as accessory',
        'accessory.accessory_id',
        'ownership.accessory_id',
      )
      .innerJoin('greenfield_moliboo_items as item', 'item.item_id', 'accessory.item_id')
      .selectAll('ownership')
      .select([
        'accessory.item_id as accessory_item_id',
        'accessory.sku as accessory_sku',
        'accessory.price_amount_minor as accessory_price',
        'accessory.price_currency as accessory_currency',
        'accessory.distribution_model as accessory_distribution',
        'item.name as item_name',
        'item.slot as item_slot',
        'item.rarity as item_rarity',
      ])
      .where('ownership.account_id', '=', accountId)
      .orderBy('ownership.acquired_at', 'desc')
      .execute()
    return {
      items: rows.map(row => ({
        ownershipId: row.ownership_id,
        accessoryId: row.accessory_id,
        itemId: (row as any).accessory_item_id,
        sku: (row as any).accessory_sku,
        name: (row as any).item_name,
        slot: (row as any).item_slot,
        rarity: (row as any).item_rarity,
        sourceListingId: row.source_listing_id,
        acquiredAt: row.acquired_at.toISOString(),
      })),
    }
  }

  /**
   * Acquire a free accessory. Priced accessories refuse with 409
   * PURCHASE_NOT_AVAILABLE — same no-payment boundary as adoption.
   * Equip stays on the existing PUT /v1/me/moliboos/outfit; this method
   * only records ownership (and the inventory grant that authorises it).
   */
  async acquireAccessory(
    accountId: string,
    accessoryIdInput: unknown,
    input: unknown,
  ): Promise<MarketplaceAccessoryOwnership> {
    const accessoryId = requiredUuid(accessoryIdInput, 'accessoryId')
    const body = object(input ?? {}, 'body')
    rejectUnknown(body, ['listingId'])
    const listingId = body.listingId === undefined || body.listingId === null || body.listingId === ''
      ? null
      : requiredUuid(body.listingId, 'listingId')
    const now = new Date()
    const ownershipId = uuidv7()
    const acquired = await this.db.transaction().execute(async trx => {
      const loaded = await this.loadAccessoryRow(trx, accessoryId)
      if (!loaded) fail('NOT_FOUND', 'Marketplace accessory not found')
      const {accessory, item} = loaded
      if (!accessory.active) fail('CONFLICT', 'This accessory is not available')
      // Re-checked here, not only at create: a legacy accessory row over
      // an earnable/premium/revoked item must never grant inventory.
      if (accessory.distribution_model !== 'open' || !isP0AccessoryItem(item)) {
        fail('CONFLICT', 'This accessory is not available')
      }
      if (accessory.price_amount_minor !== null && accessory.price_amount_minor > 0) {
        fail('PURCHASE_NOT_AVAILABLE', PURCHASE_NOT_AVAILABLE_MESSAGE)
      }
      if (listingId) {
        const listing = await trx
          .selectFrom('greenfield_moliboo_marketplace_listings')
          .selectAll()
          .where('listing_id', '=', listingId)
          .executeTakeFirst()
        if (!listing) fail('NOT_FOUND', 'Marketplace listing not found')
        const listingRow = listing as unknown as ListingRow
        if (listingRow.accessory_id !== accessoryId) {
          fail('VALIDATION_FAILED', 'Listing does not offer this accessory')
        }
        if (listingRow.status !== 'active' || listingRow.distribution_model !== 'open') {
          fail('CONFLICT', 'Listing is not active')
        }
        if (listingRow.price_amount_minor !== null && listingRow.price_amount_minor > 0) {
          fail('PURCHASE_NOT_AVAILABLE', PURCHASE_NOT_AVAILABLE_MESSAGE)
        }
      }
      const existing = await trx
        .selectFrom('greenfield_moliboo_marketplace_accessory_ownership')
        .select('ownership_id')
        .where('account_id', '=', accountId)
        .where('accessory_id', '=', accessoryId)
        .executeTakeFirst()
      if (existing) fail('CONFLICT', 'You already own this accessory')
      await trx
        .insertInto('greenfield_moliboo_marketplace_accessory_ownership')
        .values({
          ownership_id: ownershipId,
          account_id: accountId,
          accessory_id: accessoryId,
          source_listing_id: listingId,
          acquired_at: now,
        })
        .execute()
      await this.grantInventoryItem(trx, accountId, item.item_id, ownershipId)
      return {
        ownershipId,
        accessoryId,
        itemId: item.item_id,
        sku: accessory.sku,
        name: item.name,
        slot: item.slot,
        rarity: item.rarity,
        sourceListingId: listingId,
        acquiredAt: now.toISOString(),
      }
    })
    return acquired
  }

  // ---- marketplace certificates ----

  /**
   * Public verification (QR-code target for adoption / limited-edition /
   * creation certificates). Returns registry facts only: never an account
   * id, never private memory.
   */
  async verifyCertificateByRegistryId(registryId: string): Promise<MarketplaceCertificateVerification> {
    if (!isCertificateRegistryId(registryId)) fail('NOT_FOUND', 'Certificate not found')
    const row = await this.exec
      .selectFrom('greenfield_moliboo_marketplace_certificates')
      .selectAll()
      .where('registry_id', '=', registryId)
      .executeTakeFirst()
    if (!row) fail('NOT_FOUND', 'Certificate not found')
    const certificate = row as unknown as CertificateRow
    const recordValid = marketplaceCertificateStatementHash(statementFor(certificate)) === certificate.immutable_hash
    if (certificate.signature_state === 'unsigned' || !certificate.signature) {
      return {
        certificate: certificateDto(certificate),
        verification: {
          recordValid,
          signatureStatus: 'unsigned-awaiting-signature',
          signatureValid: null,
          verified: false,
        },
      }
    }
    const key = await this.exec
      .selectFrom('greenfield_publisher_signing_keys')
      .select(['public_key_pem', 'state'])
      .where('key_id', '=', certificate.signature_key_id)
      .executeTakeFirst()
    const signatureValid =
      key?.state === 'ACTIVE'
        ? verifyMarketplaceCertificateSignature({
            statement: statementFor(certificate),
            signature: certificate.signature,
            publicKeyPem: key.public_key_pem,
          })
        : false
    return {
      certificate: certificateDto(certificate),
      verification: {
        recordValid,
        signatureStatus: signatureValid ? 'signed' : 'invalid',
        signatureValid,
        verified: recordValid && signatureValid,
      },
    }
  }

  /**
   * Apply an Ed25519 signature to an unsigned Marketplace certificate.
   * The server side of the signing ceremony only: the caller supplies a
   * signature made elsewhere (offline, on Andrei's Mac, with the private
   * half of a registered key). The server verifies it against the
   * registered public key and refuses anything else — it can never
   * create a signature itself. The database guard additionally permits
   * this one update and no other.
   */
  async applySignature(input: {
    certificateRegistryId: string
    signature: string
    keyId: string
  }): Promise<MarketplaceCertificate> {
    if (!isCertificateRegistryId(input.certificateRegistryId)) fail('NOT_FOUND', 'Certificate not found')
    if (typeof input.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(input.signature)) {
      fail('VALIDATION_FAILED', 'Signature must be a base64url Ed25519 signature')
    }
    if (typeof input.keyId !== 'string' || input.keyId.length < 1 || input.keyId.length > 128) {
      fail('VALIDATION_FAILED', 'Signing key id is required')
    }
    const row = await this.exec
      .selectFrom('greenfield_moliboo_marketplace_certificates')
      .selectAll()
      .where('registry_id', '=', input.certificateRegistryId)
      .executeTakeFirst()
    if (!row) fail('NOT_FOUND', 'Certificate not found')
    const certificate = row as unknown as CertificateRow
    if (certificate.signature_state === 'signed') fail('CONFLICT', 'Certificate is already signed')
    const key = await this.exec
      .selectFrom('greenfield_publisher_signing_keys')
      .select(['public_key_pem', 'state'])
      .where('key_id', '=', input.keyId)
      .executeTakeFirst()
    if (!key) fail('NOT_FOUND', 'Signing key not found')
    if (key.state !== 'ACTIVE') fail('VALIDATION_FAILED', 'Signing key is not active')
    const valid = verifyMarketplaceCertificateSignature({
      statement: statementFor(certificate),
      signature: input.signature,
      publicKeyPem: key.public_key_pem,
    })
    if (!valid) fail('VALIDATION_FAILED', 'Signature does not match the certificate statement')
    const now = new Date()
    const updated = await this.exec
      .updateTable('greenfield_moliboo_marketplace_certificates')
      .set({
        signature: input.signature,
        signature_key_id: input.keyId,
        signature_state: 'signed',
        verified_at: now,
        updated_at: now,
      })
      .where('registry_id', '=', input.certificateRegistryId)
      .where('signature_state', '=', 'unsigned')
      .executeTakeFirst()
    if (Number(updated.numUpdatedRows) !== 1) fail('CONFLICT', 'Certificate is already signed')
    const reloaded = await this.exec
      .selectFrom('greenfield_moliboo_marketplace_certificates')
      .selectAll()
      .where('registry_id', '=', input.certificateRegistryId)
      .executeTakeFirstOrThrow()
    return certificateDto(reloaded as unknown as CertificateRow)
  }

  // ---- internal loaders ----

  private async loadListingRow(exec: Exec, listingId: string) {
    const row = await exec
      .selectFrom('greenfield_moliboo_marketplace_listings as listing')
      .leftJoin('greenfield_moliboo_characters as character', 'character.character_id', 'listing.character_id')
      .leftJoin(
        'greenfield_moliboo_creator_characters as creator',
        'creator.creator_character_id',
        'listing.creator_character_id',
      )
      .leftJoin(
        'greenfield_moliboo_marketplace_editions as edition',
        'edition.edition_id',
        'listing.edition_id',
      )
      .leftJoin(
        'greenfield_moliboo_marketplace_accessories as accessory',
        'accessory.accessory_id',
        'listing.accessory_id',
      )
      .leftJoin('greenfield_moliboo_items as item', 'item.item_id', 'accessory.item_id')
      .selectAll('listing')
      .select([
        'character.character_id as character_character_id',
        'character.character_number as character_number',
        'character.character_key as character_key',
        'character.display_name as character_display_name',
        'character.family_id as character_family_id',
        'character.series as character_series',
        'creator.creator_character_id as creator_id',
        'creator.registry_id as creator_registry_id',
        'creator.name as creator_name',
        'edition.edition_id as edition_row_id',
        'edition.registry_id as edition_registry_id',
        'edition.name as edition_name',
        'edition.supply_total as edition_supply_total',
        'edition.claimed_count as edition_claimed_count',
        'edition.status as edition_status',
        'accessory.accessory_id as accessory_row_id',
        'accessory.sku as accessory_sku',
        'item.name as item_name',
        'item.slot as item_slot',
        'item.rarity as item_rarity',
        'item.icon_key as item_icon_key',
        'accessory.active as accessory_active',
        'accessory.distribution_model as accessory_distribution',
        'item.access as item_access',
        'item.item_type as item_item_type',
        'item.active as item_active',
        'item.wearable as item_wearable',
        'item.revoked_at as item_revoked_at',
      ])
      .where('listing.listing_id', '=', listingId)
      .executeTakeFirst()
    return row as unknown as (ListingRow & Record<string, unknown>) | undefined
  }

  private async loadAccessoryRow(exec: Exec, accessoryId: string) {
    const row = await exec
      .selectFrom('greenfield_moliboo_marketplace_accessories as accessory')
      .innerJoin('greenfield_moliboo_items as item', 'item.item_id', 'accessory.item_id')
      .selectAll('accessory')
      .select([
        'item.item_id as row_item_id',
        'item.name as row_item_name',
        'item.slot as row_item_slot',
        'item.rarity as row_item_rarity',
        'item.access as row_item_access',
        'item.icon_key as row_item_icon_key',
        'item.item_type as row_item_type',
        'item.character_id as row_item_character_id',
        'item.active as row_item_active',
        'item.wearable as row_item_wearable',
        'item.revoked_at as row_item_revoked_at',
      ])
      .where('accessory.accessory_id', '=', accessoryId)
      .executeTakeFirst()
    if (!row) return null
    return {
      accessory: row as unknown as AccessoryRow,
      item: {
        item_id: (row as any).row_item_id,
        name: (row as any).row_item_name,
        slot: (row as any).row_item_slot,
        rarity: (row as any).row_item_rarity,
        access: (row as any).row_item_access,
        icon_key: (row as any).row_item_icon_key,
        item_type: (row as any).row_item_type,
        character_id: (row as any).row_item_character_id,
        active: (row as any).row_item_active,
        wearable: (row as any).row_item_wearable,
        revoked_at: (row as any).row_item_revoked_at,
      } as ItemRow,
    }
  }

  private async requireCharacter(exec: Exec, characterId: string): Promise<CharacterRow> {
    const row = await exec
      .selectFrom('greenfield_moliboo_characters')
      .selectAll()
      .where('character_id', '=', characterId)
      .executeTakeFirst()
    if (!row) fail('NOT_FOUND', 'Moliboo character not found')
    return row as unknown as CharacterRow
  }

  private async requireCreatorCharacter(exec: Exec, creatorCharacterId: string): Promise<CreatorCharacterRow> {
    const row = await exec
      .selectFrom('greenfield_moliboo_creator_characters')
      .selectAll()
      .where('creator_character_id', '=', creatorCharacterId)
      .executeTakeFirst()
    if (!row) fail('NOT_FOUND', 'Creator character not found')
    return row as unknown as CreatorCharacterRow
  }

  private async grantCharacterItem(trx: Transaction<any>, accountId: string, characterId: string, sourceRef: string) {
    const item = await trx
      .selectFrom('greenfield_moliboo_items')
      .select('item_id')
      .where('character_id', '=', characterId)
      .where('item_type', '=', 'character')
      .executeTakeFirst()
    if (!item) return
    await this.grantInventoryItem(trx, accountId, (item as {item_id: string}).item_id, sourceRef)
  }

  private async grantInventoryItem(trx: Transaction<any>, accountId: string, itemId: string, sourceRef: string) {
    await trx
      .insertInto('greenfield_moliboo_inventory')
      .values({
        account_id: accountId,
        item_id: itemId,
        source: 'marketplace',
        source_ref: sourceRef,
        grant_id: sourceRef,
      })
      .onConflict(oc => oc.doNothing())
      .execute()
  }
}

function characterRowFrom(row: Record<string, any>): CharacterRow | null {
  if (row.character_number === null || row.character_number === undefined) return null
  return {
    character_id: row.character_id,
    character_number: row.character_number,
    character_key: row.character_key,
    display_name: row.character_display_name,
    family_id: row.character_family_id,
    series: row.character_series,
  }
}

function listingTarget(row: Record<string, any>): Record<string, unknown> | null {
  if (row.listing_type === 'adoption' && row.character_character_id) {
    return {
      kind: 'character',
      characterId: row.character_character_id,
      number: row.character_number,
      key: row.character_key,
      name: row.character_display_name,
      familyId: row.character_family_id,
      series: row.character_series,
    }
  }
  if (row.listing_type === 'creator' && row.creator_id) {
    return {kind: 'creator', creatorCharacterId: row.creator_id, registryId: row.creator_registry_id, name: row.creator_name}
  }
  if (row.listing_type === 'limited_edition' && row.edition_row_id) {
    return {
      kind: 'edition',
      editionId: row.edition_row_id,
      registryId: row.edition_registry_id,
      name: row.edition_name,
      supplyTotal: row.edition_supply_total,
      claimedCount: row.edition_claimed_count,
    }
  }
  if (row.listing_type === 'accessory' && row.accessory_row_id) {
    return {
      kind: 'accessory',
      accessoryId: row.accessory_row_id,
      sku: row.accessory_sku,
      name: row.item_name,
      slot: row.item_slot,
      rarity: row.item_rarity,
      iconKey: row.item_icon_key,
    }
  }
  return null
}

function isUniqueViolation(error: unknown): boolean {
  const code = (error as any)?.code ?? (error as any)?.cause?.code
  return code === '23505' || (error instanceof Error && /duplicate key/i.test(error.message))
}
