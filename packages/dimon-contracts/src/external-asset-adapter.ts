import type {WardrobeAssetMetadataV1} from './asset-metadata.js'

/**
 * DIMON preparation slice 6 — Dimon external asset adapter (types
 * only, inactive).
 *
 * There is no implementation in this package, in the API, or anywhere else in
 * this repository: no live network, no test network, no token, no wallet, no
 * key material, no balance, no mint and no transfer. The only implementation
 * that exists is a test double inside a test file, which proves the shapes compose
 * and nothing more. DIMON is not active yet.
 *
 * Why types now: the seam is the expensive part to get wrong later. If
 * GreenField's registry ever mirrors a wardrobe edition copy to Dimon —
 * the separate Dimon Blockchain repository Andrei directed on 2026-12-13,
 * if that own-chain vision is ever built and authorised — it should do so
 * through one narrow interface, with the registry authoritative for what
 * the app shows and wears, the Dimon record a public provenance mirror,
 * and any disagreement failing closed. Dimon is our own blockchain
 * (Andrei, 2026-12-13): forking a foundation is acceptable there, but the
 * identity and address format are Dimon's own, never the same addresses
 * as another chain, and nothing here assumes Ethereum, EVM, an ERC token
 * standard, an Ethereum address or an established layer 2. No Dimon
 * network is named or chosen in this slice, and GreenField parses none of
 * it: network, address, collection, token and transaction references are
 * opaque strings whose format the Dimon Blockchain repository owns,
 * finality is a state rather than a block count, and nothing carries a
 * currency, an amount or a price.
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
 * - Every mutating request carries an idempotency key, scoped to its
 *   operation; a replay of the same key with the same payload returns the
 *   first result (a replayed transfer is the first transfer's result, not
 *   `not-current-holder`), and the same key with a different payload is a
 *   refusal, never a second external write. Linking an address is a
 *   mutating request like the other two, not an exception.
 * - No key material, seed, password or session value appears in any type
 *   here. Custody is a counsel and product decision outside this seam.
 * - No personal data leaves GreenField through this interface: subject and
 *   proof references are opaque, and the metadata document has no account,
 *   holder or address field and a closed trait vocabulary (its derivation
 *   rule, in `asset-metadata.ts`, governs the one free-text name).
 * - A reconciliation mismatch or an unknown state fails closed. Only a
 *   `final` read can match: `submitted`, `pending`, `confirmed`, `failed`
 *   and `reorganised` are all `not-final`, and `not-found` (the network
 *   answered and holds no such copy) is never conflated with `unavailable`
 *   (it did not answer). An external read alone never dresses a Moliboo,
 *   and a database edit never silently rewrites provenance.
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

/** Opaque Dimon network identifier, from a governed Dimon network registry. */
export type ExternalNetworkId = string
/**
 * Opaque Dimon address. The format is Dimon's own and belongs to the Dimon
 * Blockchain repository; GreenField neither parses nor validates it, and it
 * is never an Ethereum or other chain's address reused.
 */
export type ExternalAddress = string

export type ExternalConfirmationState =
  | 'submitted'
  | 'pending'
  | 'confirmed'
  | 'final'
  | 'failed'
  | 'reorganised'

/**
 * What produced an observation. `source` alone cannot tell a mint
 * submission from a transfer submission, and idempotency is scoped per
 * operation, so the operation travels with the reference.
 */
export type ExternalAssetOperation = 'mint-edition-copy' | 'transfer-copy' | 'read-ownership' | 'reconcile'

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
  /** Opaque Dimon collection reference; no token standard is assumed. */
  collectionRef: string
  tokenRef: string
  transactionRef: string | null
  confirmationState: ExternalConfirmationState
  metadataSchema: WardrobeAssetMetadataV1['schema']
  metadataDigest: string
  operation: ExternalAssetOperation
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
  // Separate variants on purpose: an answer holding no such copy and no
  // answer at all must stay distinguishable all the way to reconcile.
  | {status: 'not-found'; registryId: string; observedAt: string}
  | {status: 'unavailable'; registryId: string; observedAt: string}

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
