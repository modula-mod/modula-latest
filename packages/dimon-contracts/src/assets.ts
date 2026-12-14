import type {DimonAccountId, DimonAssetId, DimonCollectionId} from './identifiers.js'

/**
 * Reserved kinds only; none can be minted, held or transferred.
 * 'wardrobe-cosmetic-edition-copy' is the one kind the canonical
 * metadata document (asset-metadata.ts) accepts, named identically
 * there. A bonded Personal Moliboo, its DNA and certificate of
 * origin, essentials, earned pieces, Awakening and Specialist
 * unlocks deliberately have no kind at all.
 */
export const DIMON_ASSET_KINDS = [
  'module-entitlement',
  'creator-edition',
  'profile-collectible',
  'team-credential',
  'wardrobe-cosmetic-edition-copy',
] as const

export type DimonAssetKind = (typeof DIMON_ASSET_KINDS)[number]

export type DimonAssetStatus = 'reserved' | 'inactive'

/**
 * Reserved digital ownership shape only, in Dimon's own future
 * formats: no Ethereum, EVM or other chain is assumed.
 * DIMON is not active yet, so this is not a mint record, balance, or chain row.
 */
export type DimonAssetReservation = {
  assetId: DimonAssetId
  collectionId: DimonCollectionId
  ownerAccountId?: DimonAccountId
  kind: DimonAssetKind
  name: string
  status: DimonAssetStatus
  note: 'DIMON is not active yet'
}
