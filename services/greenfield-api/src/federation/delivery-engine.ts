import {sql} from 'kysely'
import {
  DELIVERY_MAX_ATTEMPTS,
  DELIVERY_MAX_CONCURRENT_PER_PEER,
  DurableQuotaStore,
  QuotaStoreUnavailableError,
  authorityEventKindForPayload,
  backoffMsForAttempt,
  generateTransportNonce,
  isRetryableRejectionReason,
  isTerminalRejectionReason,
  resolvePeer,
  verifyAck,
  verifyBeforeAuthorityEvent,
  verifyDiscoveryRecord,
  type AuthorityAuditEntry,
  type DeliveryFrame,
  type DirectoryDocument,
  type DiscoveryRecord,
  type MasterTrustRoot,
  type NodeManifest,
  type ResolvedPeer,
} from '@modula/greenfield-federation-delivery'
import type {GreenfieldKeyDirectory} from '@modula/greenfield-identity'
import {FederationDeliveryStore, type ClaimedEnvelope} from './delivery-store.js'
import type {PostFrame} from './peer-post.js'
import type {ModulaDb} from '../database/client.js'

/**
 * Delivery engine (GF-D05-01).
 *
 * Claims signed envelopes from the outbox (lowest pending sequence per
 * aggregate — order is preserved end to end), resolves the destination
 * peer through the verified discovery → directory → manifest chain,
 * POSTs the delivery frame, verifies the signed ack, and retries with
 * backoff. An ack marks the envelope `acked` (received), never `applied`.
 *
 * The engine holds NO private keys: the payload binding is computed at
 * signing time by FederationDeliveryStore.bindPayload, when the origin
 * key is present. The engine only transports and verifies.
 *
 * Destination routing (D05-8): the recipient principal comes from the
 * payload's `target_principal_id`; its home node comes from a verified
 * discovery record. The directory document, peer manifests and Master
 * trust roots are supplied per batch by `loadPeerDirectory`, so a
 * re-issued directory is picked up on the next batch (D05-4).
 *
 * The engine never sleeps: retries are scheduled via next_attempt_at,
 * and the next deliverBatch call picks them up. Tests inject a zero
 * backoff; production uses the D05-5 schedule.
 *
 * GF-D06-01 additions:
 * - Authority choke point (decision U12): an envelope whose payload is
 *   an authority-changing event (cutover, delegation acceptance,
 *   fencing) goes through verifyBeforeAuthorityEvent() — a FRESH
 *   directory re-fetch, never the batch's document — before anything is
 *   POSTed. The fresh record's digest is logged with the decision (an
 *   audit row in federation_authority_verifications, proof DDL 003).
 * - Durable sender quota (decision U10): before POSTing, the engine
 *   claims one token per destination peer from a DurableQuotaStore
 *   (10/s, burst 20 — the D05-7 numbers). A down store fails closed
 *   (retryable, never dead). The in-flight cap (max 4 concurrent per
 *   peer) is enforced alongside the claim.
 */

export type PeerDirectoryInput = {
  document: DirectoryDocument
  manifests: Map<string, NodeManifest> | Record<string, NodeManifest>
  trustRoots: MasterTrustRoot[]
}

export type DeliveryEngineOptions = {
  db: ModulaDb
  deliveryStore?: FederationDeliveryStore
  /** Fresh peer directory per batch (re-fetch point for rotation, D05-4). */
  loadPeerDirectory: () => PeerDirectoryInput
  /** Home-node discovery record for a principal, or null when unknown. */
  discoverHomeNode: (principalId: string) => DiscoveryRecord | null
  /** Transport. Production: createSafePeerPost(). Tests: a fake or loopback HTTP. */
  postFrame: PostFrame
  /** Clock for tests (defaults to wall time). */
  now?: () => Date
  /** Backoff override for tests (defaults to the D05-5 schedule). */
  retryDelayMs?: (attempt: number) => number | null
  /**
   * Durable sender quota store (D06, AC8). When set, one token per
   * destination peer is claimed before each POST; without it the engine
   * sends unthrottled (the D05 behaviour — M2 wires the store).
   */
  senderQuotaStore?: DurableQuotaStore
  /**
   * Fresh directory fetch for the authority choke point (D06, U12).
   * Defaults to loadPeerDirectory; the choke point must call its own
   * fetch per authority event so a stale batch document can never
   * authorise one.
   */
  refetchPeerDirectory?: () => PeerDirectoryInput | Promise<PeerDirectoryInput>
  /**
   * Audit sink for authority decisions (D06, U12). Defaults to an
   * insert into federation_authority_verifications (proof DDL 003).
   */
  recordAuthorityAudit?: (entry: AuthorityAuditEntry) => Promise<void> | void
}

export type DeliveryAttemptResult = {
  eventId: string
  // 'skipped': an ack, retry or terminal dead-letter was attempted but
  // the row had already left pending/delivering (acked or dead by a
  // racing worker, or absent), so nothing transitioned.
  outcome: 'acked' | 'retried' | 'dead' | 'skipped'
  detail: string
}

const TERMINAL_PEER_REASONS = new Set([
  'PEER_SUSPENDED',
  'PEER_REVOKED',
  'PEER_RETIRED',
  'PEER_NOT_TRUSTED',
  'MANIFEST_DIGEST_MISMATCH',
  'MANIFEST_MISMATCH',
  'BAD_MASTER_SIGNATURE',
  'UNKNOWN_PEER',
  'UNKNOWN_MASTER_KEY',
  'NODE_MISMATCH',
  'UNKNOWN_KEY',
  'WRONG_KEY_PURPOSE',
  'KEY_REVOKED',
  'KEY_SUPERSEDED',
  'KEY_ROTATED_EXPIRED',
  'BAD_SIGNATURE',
  'DIGEST_MISMATCH',
  // NOT_YET_VALID is deliberately absent: a correctly signed record or
  // manifest that is not yet in force (clock skew, pre-issued) is a
  // transient directory state, like EXPIRED pending refresh. Refuse to
  // route now, retry until it is in force or refreshed, never dead-letter.
  'BROKEN_CHAIN',
  'HOME_NODE_MISMATCH',
  'MALFORMED',
])

export class FederationDeliveryEngine {
  private readonly db: ModulaDb
  private readonly deliveryStore: FederationDeliveryStore
  private readonly loadPeerDirectory: () => PeerDirectoryInput
  private readonly discoverHomeNode: (principalId: string) => DiscoveryRecord | null
  private readonly postFrame: PostFrame
  private readonly now: () => Date
  private readonly retryDelayMs: (attempt: number) => number | null
  private readonly senderQuotaStore?: DurableQuotaStore
  private readonly refetchPeerDirectory: () => PeerDirectoryInput | Promise<PeerDirectoryInput>
  private readonly recordAuthorityAudit: (entry: AuthorityAuditEntry) => Promise<void> | void
  private readonly inFlightByPeer = new Map<string, number>()

  constructor(options: DeliveryEngineOptions) {
    this.db = options.db
    this.deliveryStore = options.deliveryStore ?? new FederationDeliveryStore()
    this.loadPeerDirectory = options.loadPeerDirectory
    this.discoverHomeNode = options.discoverHomeNode
    this.postFrame = options.postFrame
    this.now = options.now ?? (() => new Date())
    this.retryDelayMs = options.retryDelayMs ?? backoffMsForAttempt
    this.senderQuotaStore = options.senderQuotaStore
    this.refetchPeerDirectory = options.refetchPeerDirectory ?? options.loadPeerDirectory
    this.recordAuthorityAudit =
      options.recordAuthorityAudit ?? (entry => this.insertAuthorityAudit(entry))
  }

  /** Default authority-audit sink: the D06 proof table (DDL 003). */
  private async insertAuthorityAudit(entry: AuthorityAuditEntry): Promise<void> {
    await sql`
      INSERT INTO federation_authority_verifications
        (event_id, event_kind, subject_node_id, decision, reason, record_digest, directory_digest, checked_at)
      VALUES (${entry.eventId}, ${entry.eventKind}, ${entry.subjectNodeId}, ${entry.decision},
        ${entry.reason}, ${entry.recordDigest}, ${entry.directoryDigest}, ${entry.checkedAt})
    `.execute(this.db)
  }

  /** Deliver one batch (default 10 envelopes, first-per-aggregate). */
  async deliverBatch(limit = 10): Promise<DeliveryAttemptResult[]> {
    // H3: reclaim any stale `delivering` claims first, so a crashed
    // worker's envelope (and its aggregate) is retried or dead-lettered
    // instead of wedging forever.
    await this.deliveryStore.reapStaleDeliveries(this.db, this.now())
    const claimed = await this.deliveryStore.claimDue(this.db, limit, this.now())
    const results: DeliveryAttemptResult[] = []
    for (const item of claimed) {
      results.push(await this.deliverOne(item))
    }
    return results
  }

  /**
   * Dead-letter, then cascade the aggregate — but only on a real
   * transition. A predecessor acked between claim and deadLetter stays
   * acked, and its successors must not be dead-lettered past a gap
   * that never opened. Returns whether the transition happened.
   */
  private async deadLetterAndCascade(
    item: ClaimedEnvelope,
    attempts: number,
    reason: string,
    detail: string,
    now: Date,
    frame?: DeliveryFrame,
  ): Promise<boolean> {
    const transitioned = await this.deliveryStore.deadLetter(
      this.db,
      {...item, attempts},
      reason,
      detail,
      frame ?? this.frameFor(item, 'dead-letter'),
      now,
    )
    if (!transitioned) return false
    await this.deliveryStore.cascadeDeadLetterSameAggregate(
      this.db,
      item.aggregateId,
      item.sequence,
      `Predecessor ${item.eventId} dead-lettered (${reason}); later envelopes can never apply past the gap`,
      now,
    )
    return true
  }

  private skipped(
    item: ClaimedEnvelope,
    reason: string,
    detail: string,
    notDone = 'no dead-letter or cascade',
  ): DeliveryAttemptResult {
    return {
      eventId: item.eventId,
      outcome: 'skipped',
      detail: `${reason}: ${detail} (already terminal or absent; ${notDone})`,
    }
  }

  /**
   * Record a verified ack — and only report it on a real transition.
   * A row a racing worker already dead-lettered (or acked) stays as it
   * is; this call must not claim the ack.
   */
  private async acked(item: ClaimedEnvelope, detail: string, now: Date): Promise<DeliveryAttemptResult> {
    if (!(await this.deliveryStore.markAcked(this.db, item.eventId, now))) {
      return {
        eventId: item.eventId,
        outcome: 'skipped',
        detail: `${detail} (already terminal or absent; no ack recorded)`,
      }
    }
    return {eventId: item.eventId, outcome: 'acked', detail}
  }

  private async retryOrDead(
    item: ClaimedEnvelope,
    reason: string,
    detail: string,
    now: Date,
    frame?: DeliveryFrame,
  ): Promise<DeliveryAttemptResult> {
    const attempts = item.attempts + 1
    if (attempts >= DELIVERY_MAX_ATTEMPTS) {
      if (!(await this.deadLetterAndCascade(item, attempts, reason, detail, now, frame))) {
        return this.skipped(item, reason, detail)
      }
      return {eventId: item.eventId, outcome: 'dead', detail: `${reason}: ${detail} (attempts exhausted)`}
    }
    const delayMs = this.retryDelayMs(attempts)
    const nextAttemptAt = new Date(now.getTime() + (delayMs ?? 0))
    // The store counts the attempt on retry; keep the item's count in sync.
    // A guarded-out row got no retry, so never report one as scheduled.
    if (!(await this.deliveryStore.markRetry(this.db, item.eventId, `${reason}: ${detail}`, nextAttemptAt, now))) {
      return this.skipped(item, reason, detail, 'no retry scheduled')
    }
    return {eventId: item.eventId, outcome: 'retried', detail: `${reason}: ${detail}; next attempt ${nextAttemptAt.toISOString()}`}
  }

  private async deadNow(
    item: ClaimedEnvelope,
    reason: string,
    detail: string,
    now: Date,
    frame?: DeliveryFrame,
  ): Promise<DeliveryAttemptResult> {
    if (!(await this.deadLetterAndCascade(item, item.attempts + 1, reason, detail, now, frame))) {
      return this.skipped(item, reason, detail)
    }
    return {eventId: item.eventId, outcome: 'dead', detail: `${reason}: ${detail}`}
  }

  private frameFor(item: ClaimedEnvelope, transportNonce: string | 'dead-letter'): DeliveryFrame {
    return {
      protocol_version: 'gf-fed-1.0',
      envelope: item.envelope,
      payload: item.payload,
      payload_digest: item.payloadDigest ?? '',
      payload_signature: item.payloadSignature ?? '',
      transport_nonce: transportNonce === 'dead-letter' ? 'AAAAAAAAAAAAAAAAAAAAAA' : transportNonce,
    }
  }

  private async deliverOne(item: ClaimedEnvelope): Promise<DeliveryAttemptResult> {
    const now = this.now()
    // Payload binding must exist: an envelope without one was never
    // bound at signing time and must never be delivered unbound.
    if (!item.payloadDigest || !item.payloadSignature) {
      return this.deadNow(item, 'PAYLOAD_NOT_BOUND', 'Envelope has no payload binding; bindPayload must run at signing time', now)
    }
    // Destination: the recipient principal named by the payload.
    const payloadRecord =
      typeof item.payload === 'object' && item.payload !== null && !Array.isArray(item.payload)
        ? (item.payload as Record<string, unknown>)
        : null
    const targetPrincipalId = payloadRecord?.target_principal_id
    if (typeof targetPrincipalId !== 'string' || targetPrincipalId.length === 0) {
      return this.deadNow(
        item,
        'NOT_ROUTABLE',
        'Payload carries no target_principal_id; no destination node can be resolved',
        now,
      )
    }
    // Resolve the peer through discovery → directory → manifest.
    let peer: ResolvedPeer
    let keyDirectory: GreenfieldKeyDirectory
    try {
      const directory = this.loadPeerDirectory()
      const discovery = this.discoverHomeNode(targetPrincipalId)
      if (!discovery) {
        return this.retryOrDead(item, 'DISCOVERY_NOT_FOUND', `No discovery record for principal ${targetPrincipalId}`, now)
      }
      const directoryRecord = directory.document.records.find(record => record.node_id === discovery.home_node_id) ?? null
      const discoveryVerification = verifyDiscoveryRecord(discovery, directory.trustRoots, directoryRecord, now)
      if (!discoveryVerification.valid) {
        if (discoveryVerification.reason === 'EXPIRED' || discoveryVerification.reason === 'TTL_EXCEEDED' || discoveryVerification.reason === 'NOT_YET_VALID') {
          return this.retryOrDead(item, discoveryVerification.reason, discoveryVerification.detail, now)
        }
        return this.deadNow(item, discoveryVerification.reason, discoveryVerification.detail, now)
      }
      // Authority choke point (D06, U12): an authority-changing event
      // (cutover, delegation acceptance, fencing) is verified against a
      // FRESHLY re-fetched directory before anything is sent. A stale
      // batch document can never authorise one; an unreachable directory
      // fails closed (retryable), a revoked/suspended peer is terminal.
      const authorityKind = authorityEventKindForPayload(payloadRecord)
      if (authorityKind !== null) {
        const verification = await verifyBeforeAuthorityEvent({
          eventKind: authorityKind,
          eventId: item.eventId,
          subjectNodeId: discovery.home_node_id,
          fetchFreshDirectory: () => this.refetchPeerDirectory(),
          audit: entry => this.recordAuthorityAudit(entry),
          now,
        })
        if (!verification.allowed) {
          if (TERMINAL_PEER_REASONS.has(verification.reason)) {
            return this.deadNow(item, verification.reason, verification.detail, now)
          }
          return this.retryOrDead(item, verification.reason, verification.detail, now)
        }
      }
      peer = resolvePeer(discovery.home_node_id, directory.document, directory.manifests, directory.trustRoots, {now})
      keyDirectory = peer.keyDirectory
    } catch (error) {
      if (error instanceof Error && 'reason' in error) {
        const reason = (error as {reason: string}).reason
        if (TERMINAL_PEER_REASONS.has(reason)) {
          return this.deadNow(item, reason, error.message, now)
        }
        return this.retryOrDead(item, reason, error.message, now)
      }
      return this.retryOrDead(item, 'PEER_RESOLUTION_FAILED', error instanceof Error ? error.message : String(error), now)
    }
    // POST the frame with a fresh transport nonce.
    const transportNonce = generateTransportNonce()
    const frame = this.frameFor(item, transportNonce)
    // Durable sender quota (D06, AC8): claim one token for the
    // destination peer before POSTing. A down store fails closed
    // (retryable); an exhausted budget is retryable, never terminal.
    if (this.senderQuotaStore) {
      try {
        const claim = await this.senderQuotaStore.tryConsume('sender', peer.nodeId, now)
        if (!claim.allowed) {
          return this.retryOrDead(item, 'QUOTA_EXCEEDED', `Sender delivery quota exceeded for peer ${peer.nodeId}`, now)
        }
      } catch (error) {
        if (error instanceof QuotaStoreUnavailableError) {
          return this.retryOrDead(item, 'QUOTA_STORE_UNAVAILABLE', error.message, now)
        }
        throw error
      }
    }
    // Max concurrent in-flight deliveries per peer (D05-7: 4). The
    // claim above bounds the rate; this bounds the flight.
    const inFlight = this.inFlightByPeer.get(peer.nodeId) ?? 0
    if (inFlight >= DELIVERY_MAX_CONCURRENT_PER_PEER) {
      return this.retryOrDead(
        item,
        'QUOTA_EXCEEDED',
        `Max ${DELIVERY_MAX_CONCURRENT_PER_PEER} concurrent deliveries to peer ${peer.nodeId} in flight`,
        now,
      )
    }
    this.inFlightByPeer.set(peer.nodeId, inFlight + 1)
    let response: {status: number; body: Buffer}
    try {
      response = await this.postFrame(peer, JSON.stringify(frame), transportNonce)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return this.retryOrDead(item, 'TRANSPORT_ERROR', message, now)
    } finally {
      const remaining = (this.inFlightByPeer.get(peer.nodeId) ?? 1) - 1
      if (remaining <= 0) this.inFlightByPeer.delete(peer.nodeId)
      else this.inFlightByPeer.set(peer.nodeId, remaining)
    }
    // 200: verify the signed ack before marking anything delivered.
    if (response.status === 200) {
      let ack: unknown
      try {
        ack = JSON.parse(response.body.toString('utf8'))
      } catch {
        return this.retryOrDead(item, 'ACK_MALFORMED', 'Receiver returned 200 with a non-JSON ack', now)
      }
      const verification = verifyAck(
        ack,
        keyDirectory,
        {eventId: item.eventId, receiverNodeId: peer.nodeId, transportNonce},
        now,
      )
      if (!verification.valid) {
        return this.retryOrDead(item, verification.reason, verification.detail, now, frame)
      }
      return this.acked(item, `Ack verified (receiver ${peer.nodeId})`, now)
    }
    // Non-200: a JSON reason body decides terminal vs retryable.
    let reason = 'HTTP_ERROR'
    let detail = `Receiver returned HTTP ${response.status}`
    try {
      const parsed = JSON.parse(response.body.toString('utf8')) as {reason?: unknown; detail?: unknown}
      if (typeof parsed.reason === 'string') reason = parsed.reason
      if (typeof parsed.detail === 'string') detail = parsed.detail
    } catch {
      // No reason body: treat 4xx as terminal (the receiver refused the
      // frame and says nothing more), 5xx as retryable.
      if (response.status >= 400 && response.status < 500) {
        return this.deadNow(item, reason, detail, now, frame)
      }
      return this.retryOrDead(item, reason, detail, now, frame)
    }
    if (reason === 'EVENT_REPLAY') {
      return this.acked(item, 'Receiver already has this envelope (EVENT_REPLAY)', now)
    }
    if (isTerminalRejectionReason(reason)) {
      return this.deadNow(item, reason, detail, now, frame)
    }
    if (isRetryableRejectionReason(reason)) {
      return this.retryOrDead(item, reason, detail, now, frame)
    }
    if (response.status >= 400 && response.status < 500) {
      return this.deadNow(item, reason, detail, now, frame)
    }
    return this.retryOrDead(item, reason, detail, now, frame)
  }
}
