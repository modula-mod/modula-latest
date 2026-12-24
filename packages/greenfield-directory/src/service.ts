import type {DirectoryDocument, MasterTrustRoot} from '@modula/greenfield-federation-delivery'
import {DirectoryError} from './errors.js'
import {
  answerChallenge,
  certifyNode,
  getRecordForDirectFetch,
  getRecordForDiscovery,
  lapseExpiredPending,
  lapseOldestPending,
  submitRegistration,
  type DirectoryOptions,
  type RegistrationSubmission,
} from './registration.js'
import {
  liftQuarantine,
  listNodeTransitions,
  quarantineNode,
  retireNode,
  reinstateNode,
  revokeNode,
  suspendNode,
  type RetireInput,
} from './lifecycle.js'
import {
  assertValidRecordSetDocument,
  buildRecordSetDocument,
  verifiableTrustRoots,
} from './record-set.js'
import {
  listVerifiableTrustRoots,
  rotateMasterKey,
  submitMasterRollover,
  submitNodeRotation,
  type MasterRotationResult,
} from './rotation.js'
import type {DirectoryStore} from './store.js'
import type {
  CertificationChecklist,
  CertificationRecord,
  MasterRolloverStatement,
  MasterSigner,
  NodeRotationSubmission,
  RekeyEvent,
  RetirementRecord,
  StoredDirectoryRecord,
  TrustRootDocument,
  TrustRootRow,
} from './types.js'

/**
 * The directory runtime service (GF-D06-01, Child A).
 *
 * A thin facade over the registration / lifecycle / rotation / publication
 * modules, bound to one store. The service holds no keys: Master signing
 * is injected per call (operator ceremony), and node keys are only ever
 * verified, never held. Pure logic lives in the modules; this class is
 * the object the API route handlers and the tests construct.
 */
export class DirectoryService {
  constructor(
    private readonly store: DirectoryStore,
    private readonly opts: DirectoryOptions = {},
  ) {}

  // -- Registration (AC2) -------------------------------------------------

  submitRegistration(manifest: unknown): Promise<RegistrationSubmission> {
    return submitRegistration(this.store, manifest, this.opts)
  }

  answerChallenge(input: {nodeId: string; nonce: string; signature: string}): Promise<{
    record: StoredDirectoryRecord
    reissued: boolean
  }> {
    return answerChallenge(this.store, input, this.opts)
  }

  certifyNode(
    nodeId: string,
    checklist: CertificationChecklist,
    actor: string,
  ): Promise<{record: StoredDirectoryRecord; certification: CertificationRecord}> {
    return certifyNode(this.store, nodeId, checklist, actor, this.opts)
  }

  lapseExpiredPending(now: Date): Promise<number> {
    return lapseExpiredPending(this.store, now)
  }

  lapseOldestPending(count: number, now: Date): Promise<number> {
    return lapseOldestPending(this.store, count, now)
  }

  // -- Reads ---------------------------------------------------------------

  getRecordForDiscovery(nodeId: string, now: Date) {
    return getRecordForDiscovery(this.store, nodeId, now)
  }

  getRecordForDirectFetch(nodeId: string) {
    return getRecordForDirectFetch(this.store, nodeId)
  }

  getRecordByNodeId(nodeId: string): Promise<StoredDirectoryRecord | null> {
    return this.store.getRecordByNodeId(nodeId)
  }

  listRecords(): Promise<StoredDirectoryRecord[]> {
    return this.store.listRecords()
  }

  countPending(): Promise<number> {
    return this.store.countPending()
  }

  listTombstones() {
    return this.store.listTombstones()
  }

  listTransitions(nodeId: string) {
    return listNodeTransitions(this.store, nodeId)
  }

  // -- Lifecycle (AC3, AC7) ------------------------------------------------

  suspendNode(nodeId: string, reason: string, actor: string): Promise<StoredDirectoryRecord> {
    return suspendNode(this.store, nodeId, reason, actor, this.opts)
  }

  reinstateNode(
    nodeId: string,
    reason: string,
    actor: string,
    options: {requireRecertification?: boolean} = {},
  ): Promise<StoredDirectoryRecord> {
    return reinstateNode(this.store, nodeId, reason, actor, {...this.opts, ...options})
  }

  revokeNode(nodeId: string, reason: string, actor: string): Promise<StoredDirectoryRecord> {
    return revokeNode(this.store, nodeId, reason, actor, this.opts)
  }

  retireNode(
    nodeId: string,
    reason: string,
    actor: string,
    input: RetireInput,
  ): Promise<{record: StoredDirectoryRecord; retirement: RetirementRecord}> {
    return retireNode(this.store, nodeId, reason, actor, input, this.opts)
  }

  quarantineNode(nodeId: string, reason: string, actor: string): Promise<StoredDirectoryRecord> {
    return quarantineNode(this.store, nodeId, reason, actor, this.opts)
  }

  liftQuarantine(nodeId: string, reason: string, actor: string): Promise<StoredDirectoryRecord> {
    return liftQuarantine(this.store, nodeId, reason, actor, this.opts)
  }

  // -- Publication (AC1) ----------------------------------------------------

  /** Build + sign + store the Master-signed record-set document. */
  async publishRecordSet(signer: MasterSigner, now: Date = new Date()): Promise<DirectoryDocument> {
    const records = await this.store.listRecords()
    const document = buildRecordSetDocument(records, signer, now)
    return this.storePublishedDocumentIfNotStale(document)
  }

  /** Accept a pre-signed record-set document (operator ceremony signs off-API): verify against the current verifiable roots, then store. */
  async storePublishedDocument(document: unknown, now: Date = new Date()): Promise<DirectoryDocument> {
    const roots = await this.listVerifiableTrustRoots(now)
    const verified = assertValidRecordSetDocument(document, roots, now)
    return this.storePublishedDocumentIfNotStale(verified)
  }

  /**
   * Refuse a document older than the published latest. Stores select
   * the latest by issued_at, so an older document would otherwise be
   * accepted with a success response but never served, silently
   * hiding a stale operator submission or a clock that moved
   * backwards. Same-timestamp publication keeps its existing
   * behaviour (the rotation vectors republish at one instant).
   * This is a check-then-store guard, not a store-level atomic
   * compare-and-swap: two concurrent publishers can still race.
   */
  private async storePublishedDocumentIfNotStale(
    document: DirectoryDocument,
  ): Promise<DirectoryDocument> {
    const latest = await this.store.getLatestPublishedDocument()
    if (latest) {
      const issued = Date.parse(document.issued_at)
      const latestIssued = Date.parse(latest.issued_at)
      if (!Number.isFinite(issued) || !Number.isFinite(latestIssued)) {
        throw new DirectoryError(
          'MALFORMED',
          'Directory document issued_at must be a valid timestamp',
        )
      }
      if (issued < latestIssued) {
        throw new DirectoryError(
          'INVALID_TRANSITION',
          `Directory document issued_at ${document.issued_at} is older than the published document at ${latest.issued_at}`,
        )
      }
    }
    await this.store.storePublishedDocument(document)
    return document
  }

  getLatestPublishedDocument(): Promise<DirectoryDocument | null> {
    return this.store.getLatestPublishedDocument()
  }

  // -- Master trust roots + rotation (AC9) -----------------------------------

  async seedTrustRoot(root: TrustRootRow): Promise<void> {
    await this.store.upsertTrustRoot(root)
  }

  listVerifiableTrustRoots(now: Date): Promise<MasterTrustRoot[]> {
    return listVerifiableTrustRoots(this.store, now)
  }

  listTrustRoots(): Promise<TrustRootRow[]> {
    return this.store.listTrustRoots()
  }

  getLatestTrustRootDocument(): Promise<TrustRootDocument | null> {
    return this.store.getLatestTrustRootDocument()
  }

  rotateMasterKey(input: {
    oldSigner: MasterSigner
    newKeyId: string
    newPublicKeyDerBase64: string
    newSigner: MasterSigner
  }): Promise<MasterRotationResult> {
    return rotateMasterKey(this.store, input, this.opts)
  }

  submitMasterRollover(input: {
    rollover: MasterRolloverStatement
    trustRootDocument: TrustRootDocument
  }): Promise<MasterRotationResult> {
    return submitMasterRollover(this.store, input, this.opts)
  }

  // -- NODE_IDENTITY rotation (U8) -------------------------------------------

  submitNodeRotation(submission: NodeRotationSubmission): Promise<RekeyEvent> {
    return submitNodeRotation(this.store, submission, this.opts)
  }

  listRotations(nodeId: string) {
    return this.store.listRotations(nodeId)
  }

  // -- Internal ---------------------------------------------------------------

  /** The verifiable roots for a document check, without a store round trip in tests. */
  static verifiableTrustRoots(roots: TrustRootRow[], now: Date): MasterTrustRoot[] {
    return verifiableTrustRoots(roots, now)
  }
}

export {DirectoryError}
