import {createHash} from 'node:crypto'

import {canonicalJsonStringify} from '@modula/greenfield-protocol'

/**
 * Moliboo wardrobe P0 catalogue — pure contract logic (no database).
 *
 * P0 is a read-only catalogue over the effect-free cosmetics that already
 * exist in the server (migration 083 free + earnable rows). It is not a
 * shop: there are no prices, no checkout, no grants, no supply, no rarity
 * marketing, and no token, wallet, balance or minting concept anywhere in
 * this contract. A bonded Personal Moliboo is never a catalogue item.
 *
 * Each entry carries a stable catalogue id and a canonical metadata hash
 * so a future, separately authorised registry (including any later DIMON
 * work) can reference exactly the descriptive metadata that was shown,
 * without P0 implying that such a link, asset or value exists today.
 */

export const MOLIBOO_WARDROBE_CATALOGUE_SCHEMA = 'modula.moliboo.wardrobe-catalogue.v1'
export const MOLIBOO_WARDROBE_ITEM_SCHEMA = 'modula.moliboo.wardrobe-item.v1'

export type MolibooWardrobeAccess = 'free' | 'earnable'
export type MolibooWardrobeState = 'free' | 'earnable' | 'owned'

export type MolibooWardrobeItemMetadata = {
  schema: typeof MOLIBOO_WARDROBE_ITEM_SCHEMA
  catalogueId: string
  itemId: string
  name: string
  slot: string
  family: string | null
  setId: string | null
  iconKey: string
  palette: string[]
}

export type MolibooWardrobeCatalogueItem = MolibooWardrobeItemMetadata & {
  access: MolibooWardrobeAccess
  state: MolibooWardrobeState
  /** Direct, exact-piece unlock quest for earnable items; never a
   * surprise/random pool, and null for free items. */
  unlockQuestId: string | null
  metadataHash: string
  metadataHashAlgorithm: 'sha256'
}

export function molibooWardrobeCatalogueId(itemId: string): string {
  return `modula:moliboo:wardrobe:${itemId}`
}

/**
 * SHA-256 over the canonical JSON (sorted keys,
 * @modula/greenfield-protocol) of the descriptive metadata only.
 *
 * Deliberately excluded: access, per-account state, unlock quest, sort
 * order, rarity and anything commercial. Changing how an item is offered
 * therefore never rewrites what the item is; correcting its descriptive
 * metadata does change the hash, which is the point of a metadata hash.
 */
export function molibooWardrobeMetadataHash(metadata: MolibooWardrobeItemMetadata): string {
  return createHash('sha256').update(canonicalJsonStringify(metadata), 'utf8').digest('hex')
}

export function buildMolibooWardrobeCatalogueItem(input: {
  itemId: string
  name: string
  slot: string
  family: string | null
  setId: string | null
  iconKey: string
  palette: string[]
  access: MolibooWardrobeAccess
  owned: boolean
  unlockQuestId: string | null
}): MolibooWardrobeCatalogueItem {
  const metadata: MolibooWardrobeItemMetadata = {
    schema: MOLIBOO_WARDROBE_ITEM_SCHEMA,
    catalogueId: molibooWardrobeCatalogueId(input.itemId),
    itemId: input.itemId,
    name: input.name,
    slot: input.slot,
    family: input.family,
    setId: input.setId,
    iconKey: input.iconKey,
    palette: [...input.palette],
  }
  return {
    ...metadata,
    access: input.access,
    state: input.owned ? 'owned' : input.access,
    unlockQuestId: input.access === 'earnable' ? input.unlockQuestId : null,
    metadataHash: molibooWardrobeMetadataHash(metadata),
    metadataHashAlgorithm: 'sha256',
  }
}
