import type {WardrobeAssetMetadataV1} from './asset-metadata.js'

/**
 * DIMON preparation slice 6 — chain-agnostic external asset adapter (types
 * only, inactive).
 *
 * There is no implementation in this package, in the API, or anywhere else in
 * this repository: no live network, no test network, no token, no wallet, no
 * key material, no balance, no mint and no transfer. The only implementation
 * that exists is a test double inside a test file, which proves the shapes compose
 * and nothing more. DIMON is not active yet.
 *
 * Why types now: the seam is the expensive part to get wrong later. If
 * GreenField's registry ever mirrors a wardrobe edition copy to an external
 * network — the separate Dimon Blockchain repository Andrei directed on
 * 2026-12-13, if that own-chain vision is ever built and authorised, or any
 * other governed network — it should do so through one
 * narrow interface, with the registry authoritative for what the app shows
 * and wears, the external record a public provenance mirror, and any
 * disagreement failing closed. No network is named here, and no field assumes
 * one: addresses, contract references, token references and transaction
 * references are opaque strings, finality is a state rather than a block
 * count, and nothing carries a currency, an amount or a price.
 *
 * Rules any future implementation inherits, stated so they cannot be
 * rediscovered as optional:
 *
 * - Only a `WardrobeAssetMetadataV1` document can be mirrored. A bonded
 *   Personal, DNA, certificates of origin, essentials, earned pieces,
 *   Awakening and Specialist unlocks have no metadata kind, so they cannot
 *   reach this interface.
 * - The implementation must recompute the metadata digest and refuse a
 *   request whose digest does not match its document.
 * - Every mutating request carries an idempotency key; a replay of the same
 *   key with the same payload returns the first result, and the same key
 *   with a different payload is a refusal, never a second external write.
 * - No key material, seed, password or session value appears in any type
 *   here. Custody is a counsel and product decision outside this seam.
 * - No personal data leaves GreenField through this interface: subject and
 *   proof references are opaque, and the metadata document carries no account
 *   id, holder or address.
 * - A reconciliation mismatch or an unknown state fails closed. An external
 *   read alone never dresses a Moliboo, and a database edit never silently
 *   rewrites provenance.
 * - No chain code lives in this repository. Dimon Blockchain is a separate
 *   repository and a separate decision; this seam is all GreenField holds,
 *   and an adapter reference is not a certificate (OD-007: the Genesis birth
 *   record stands, NFT certificates remain unestablished).
 *
 * The append-only `external_asset_refs` storage design that would sit behind
 * this interface is documented, not migrated, in
 * `docs/architecture/dimon-slices-5-6-external-asset-refs.md`.
 */

export const DIMON_EXTERNAL_ADAPTER_STATUS = 'inactive-interface-only' as const

/** Opaque network identifier. No network is chosen or named in this slice. */
export type ExternalNetworkId = string
/** Opaque external address. Format belongs to a future implementation. */
export type ExternalAddress = string

export type ExternalConfirmationState =
  | 'submitted'
  | 'pending'
  | 'confirmed'
  | 'final'
  | 'failed'
  | 'reorganised'

/**
 * One append-only observation of where a registry copy is mirrored. A new
 * state is a new reference that supersedes the old one; a reference is never
 * edited in place, so provenance keeps its history including its mistakes.
 */
export type ExternalAssetRef = {
  refId: string
  /** GreenField registry id of the wardrobe edition copy. */
  registryId: string
  networkId: ExternalNetworkId
  contractRef: string
  tokenRef: string
  transactionRef: string | null
  confirmationState: ExternalConfirmationState
  metadataSchema: WardrobeAssetMetadataV1['schema']
  metadataDigest: string
  source: 'adapter-submission' | 'adapter-read' | 'reconciliation'
  supersedesRefId: string | null
  observedAt: string
}

export type LinkAddressRequest = {
  idempotencyKey: string
  networkId: ExternalNetworkId
  address: ExternalAddress
  /** Opaque GreenField subject reference — never an account id sent outward. */
  subjectRef: string
  /**
   * Reference to a proof of control verified by the caller. The proof itself,
   * and any key material behind it, never crosses this interface.
   */
  proofOfControlRef: string
}

export type LinkAddressResult =
  | {
      status: 'linked'
      networkId: ExternalNetworkId
      address: ExternalAddress
      subjectRef: string
      linkedAt: string
    }
  | {status: 'refused'; reason: 'proof-not-accepted' | 'address-not-valid' | 'idempotency-conflict'}

export type MintEditionCopyRequest = {
  idempotencyKey: string
  networkId: ExternalNetworkId
  /** The whole document, not a digest alone, so the digest can be rechecked. */
  metadata: WardrobeAssetMetadataV1
  metadataDigest: string
  /** Where Modula serves the canonical document; a dead gateway orphans nothing. */
  metadataReference: string
  recipientAddress: ExternalAddress
}

export type MintEditionCopyResult =
  | {status: 'submitted' | 'already-mirrored'; ref: ExternalAssetRef}
  | {
      status: 'refused'
      reason: 'metadata-digest-mismatch' | 'address-not-valid' | 'idempotency-conflict' | 'network-unavailable'
    }

export type TransferCopyRequest = {
  idempotencyKey: string
  ref: ExternalAssetRef
  fromAddress: ExternalAddress
  toAddress: ExternalAddress
}

export type TransferCopyResult =
  | {status: 'submitted'; ref: ExternalAssetRef}
  | {
      status: 'refused'
      reason: 'not-current-holder' | 'address-not-valid' | 'idempotency-conflict' | 'network-unavailable'
    }

export type ReadOwnershipRequest = {ref: ExternalAssetRef}

export type ReadOwnershipResult =
  | {
      status: 'found'
      registryId: string
      holderAddress: ExternalAddress
      confirmationState: ExternalConfirmationState
      metadataDigest: string
      observedAt: string
    }
  | {status: 'not-found' | 'unavailable'; registryId: string; observedAt: string}

export type ReconcileRequest = {
  registryId: string
  ref: ExternalAssetRef
  /** What the GreenField registry believes, which stays authoritative in app. */
  expectedHolderAddress: ExternalAddress | null
  expectedMetadataDigest: string
}

export type ReconcileResult =
  | {status: 'match'; registryId: string; action: 'none'; observedAt: string}
  | {
      status: 'mismatch' | 'unknown'
      registryId: string
      /** The only action a disagreement may take without a human decision. */
      action: 'fail-closed'
      detail: 'holder-differs' | 'metadata-digest-differs' | 'not-found' | 'unavailable' | 'not-final'
      observedAt: string
    }

/**
 * The whole seam. Five operations, no balances, no amounts, no prices, no
 * custody and no currency — a wardrobe provenance mirror is all this is for.
 */
export interface ExternalAssetAdapter {
  readonly status: typeof DIMON_EXTERNAL_ADAPTER_STATUS | 'authorised-implementation'
  linkAddress(request: LinkAddressRequest): Promise<LinkAddressResult>
  mintEditionCopy(request: MintEditionCopyRequest): Promise<MintEditionCopyResult>
  transferCopy(request: TransferCopyRequest): Promise<TransferCopyResult>
  readOwnership(request: ReadOwnershipRequest): Promise<ReadOwnershipResult>
  reconcile(request: ReconcileRequest): Promise<ReconcileResult>
}
