/**
 * Reserved DIMON event type names. Nothing emits or persists these
 * events, and no ledger or chain exists behind them. (Migration 019
 * separately seeded dimon.* event schemas into the event registry;
 * retiring those rows needs a migration, documented in
 * docs/architecture/dimon-slices-1-2-export-deletion-and-stub-hygiene.md.)
 */
import type {DimonAssetId, DimonCollectionId} from './identifiers.js'

export type DimonEventType =
  | 'dimon.account.linked'
  | 'dimon.transaction.requested'
  | 'dimon.transaction.approved'
  | 'dimon.ledger.audited'
  | 'dimon.asset.mint.requested'
  | 'dimon.asset.transfer.requested'
  | 'dimon.asset.entitlement.reserved'
  | 'dimon.asset.metadata.reserved'

export type DimonEventEnvelope = {
  eventType: DimonEventType
  dimonAccountId: string
  occurredAt: string
}

export type DimonAssetEventEnvelope = DimonEventEnvelope & {
  assetId: DimonAssetId
  collectionId?: DimonCollectionId
  status: 'reserved'
}
