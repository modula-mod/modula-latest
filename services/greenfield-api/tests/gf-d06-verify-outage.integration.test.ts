import {sql} from 'kysely'
import pg from 'pg'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {FederationOutboxStore} from '../src/federation/outbox-store.js'
import {FederationDeliveryStore} from '../src/federation/delivery-store.js'
import {FederationDeliveryEngine} from '../src/federation/delivery-engine.js'
import {createSafePeerPost, type PostFrame} from '../src/federation/peer-post.js'
import {
  DurableQuotaStore,
  checkCachedRecordForRead,
  manifestDigest,
  verifyBeforeAuthorityEvent,
  type AuthorityAuditEntry,
  type DirectoryDocument,
  type DiscoveryRecord,
  type MasterTrustRoot,
  type NodeManifest,
} from '@modula/greenfield-federation-delivery'
import {mintPrincipalId, uuidv7} from '@modula/greenfield-identity'
import {
  applyFederationDdl,
  buildDirectoryDocument,
  buildDiscoveryRecord,
  buildManifest,
  buildRecord,
  createProofDatabase,
  dropProofDatabase,
  makeKey,
  signAuthorityEvent,
  signFollow,
  startDurableReceiverOnUrl,
  type DurableReceiver,
} from './gf-d06-federation-proof-helpers.js'

/**
 * GF-D06-01 verification choke point, Master-outage and pull re-check
 * proof (AC4, AC10, AC12 parts of U12).
 *
 * Two disposable databases (node A sender, node B receiver), two local
 * proof nodes on loopback, real HTTP delivery between them — the D05
 * harness, extended. The directory is modelled as two documents the
 * engine can tell apart: the CACHED document the batch load returns,
 * and the FRESH document the choke point's re-fetch returns. That
 * separation is exactly what the re-fetch rule is about: a stale cached
 * record must never authorise an authority-changing event.
 *
 * - AC12: cutover / delegation acceptance / fencing each pass through
 *   verifyBeforeAuthorityEvent(); a fresh revocation/suspension refuses
 *   the event with no POST; the fresh record's digest is logged with
 *   the decision (audit row).
 * - AC10: with the directory unreachable, authority writes fail closed,
 *   ordinary writes continue on a within-TTL cached record (bounded
 *   cached trust), no write opens on a past-expiry record, and reads
 *   stop past expiry.
 * - AC4: a revocation published by the directory is visible to a
 *   conformant peer on its next re-check — immediately, far inside the
 *   24h bound; the bound itself is the record TTL (24h), proved by the
 *   past-expiry refusal.
 * - AC8 (engine side): the durable sender quota and the 4-concurrent
 *   cap are enforced before POST, fail closed when the store is down.
 *
 * Skipped without MODULA_TEST_DATABASE_URL + MODULA_TEST_ADMIN_DATABASE_URL.
 * Runs in CI via the migration-validation job's D06 proof step with the
 * zero-skip guard — NOT via the plain `pnpm api:test` job, which has no
 * database.
 */

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = baseDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

describeIfDb.sequential('GF-D06-01 verification, outage and pull re-check proof (AC4/AC10/AC12)', () => {
  const outboxStore = new FederationOutboxStore()
  const deliveryStore = new FederationDeliveryStore()
  const nodeAKey = makeKey('d06-verify-node-a-key')
  const nodeBKey = makeKey('d06-verify-node-b-key')
  const masterKey = makeKey('d06-verify-master-key')
  const trustRoots: MasterTrustRoot[] = [
    {keyId: 'd06-verify-master-key', publicKeyDerBase64: masterKey.descriptor.publicKeyDerBase64},
  ]
  const nodeAId = 'gf-node:00000000-0000-7000-8000-0000000000e1'
  const nodeBId = 'gf-node:00000000-0000-7000-8000-0000000000e2'
  const targetPrincipalId = mintPrincipalId()
  const actorPrincipalId = mintPrincipalId()

  let dbA: ModulaDb | undefined
  let dbAName = ''
  let dbB: ModulaDb | undefined
  let dbBName = ''
  let urlA = ''
  let receiver: DurableReceiver | undefined
  let manifestA: NodeManifest
  let manifestB: NodeManifest
  let certifiedDocument: DirectoryDocument
  let discoveryForTarget: DiscoveryRecord
  const discoveries = new Map<string, DiscoveryRecord>()
  let posts = 0

  const directoryState = {
    reachable: true,
    cachedDocument: undefined as unknown as DirectoryDocument,
    freshDocument: undefined as unknown as DirectoryDocument,
    refetchCalls: 0,
  }

  function manifests(): Map<string, NodeManifest> {
    return new Map([
      [nodeAId, manifestA],
      [nodeBId, manifestB],
    ])
  }

  function makeEngine(overrides: {
    postFrame?: PostFrame
    now?: () => Date
    senderQuotaStore?: DurableQuotaStore
    recordAuthorityAudit?: (entry: AuthorityAuditEntry) => Promise<void> | void
    retryDelayMs?: (attempt: number) => number | null
  } = {}) {
    const countingPost: PostFrame = async (peer, body, nonce) => {
      posts += 1
      return createSafePeerPost()(peer, body, nonce)
    }
    return new FederationDeliveryEngine({
      db: dbA!,
      deliveryStore,
      loadPeerDirectory: () => ({
        document: directoryState.cachedDocument,
        manifests: manifests(),
        trustRoots,
      }),
      refetchPeerDirectory: () => {
        directoryState.refetchCalls += 1
        if (!directoryState.reachable) {
          throw new Error('directory unreachable (simulated Master outage)')
        }
        return {document: directoryState.freshDocument, manifests: manifests(), trustRoots}
      },
      discoverHomeNode: principalId => discoveries.get(principalId) ?? null,
      postFrame: overrides.postFrame ?? countingPost,
      retryDelayMs: overrides.retryDelayMs ?? (() => 0),
      now: overrides.now,
      senderQuotaStore: overrides.senderQuotaStore,
      recordAuthorityAudit: overrides.recordAuthorityAudit,
    })
  }

  function certifiedDocuments(): DirectoryDocument {
    return buildDirectoryDocument(
      [buildRecord(nodeAId, manifestA), buildRecord(nodeBId, manifestB)],
      masterKey,
    )
  }

  beforeAll(async () => {
    const a = await createProofDatabase(adminDatabaseUrl!, baseDatabaseUrl!, 'verify_a')
    dbA = a.db
    dbAName = a.name
    urlA = a.url
    const b = await createProofDatabase(adminDatabaseUrl!, baseDatabaseUrl!, 'verify_b')
    dbB = b.db
    dbBName = b.name
    await applyFederationDdl(dbA)
    await applyFederationDdl(dbB)
    receiver = await startDurableReceiverOnUrl(dbB, b.url, {
      nodeId: nodeBId,
      nodeKey: nodeBKey,
      initialSender: {nodeId: nodeAId, keyDirectory: {nodeId: nodeAId, keys: [nodeAKey.descriptor]}},
    })
    manifestA = buildManifest(nodeAId, nodeAKey, 'http://127.0.0.1:4119')
    manifestB = buildManifest(nodeBId, nodeBKey, `http://127.0.0.1:${receiver.port}`)
    certifiedDocument = certifiedDocuments()
    directoryState.cachedDocument = certifiedDocument
    directoryState.freshDocument = certifiedDocument
    discoveryForTarget = buildDiscoveryRecord(targetPrincipalId, nodeBId, manifestB, masterKey)
    discoveries.set(targetPrincipalId, discoveryForTarget)
  }, 300_000)

  afterAll(async () => {
    await receiver?.stop().catch(() => undefined)
    if (dbA) await dropProofDatabase(adminDatabaseUrl!, dbA, dbAName)
    if (dbB) await dropProofDatabase(adminDatabaseUrl!, dbB, dbBName)
  })

  beforeEach(() => {
    posts = 0
    directoryState.reachable = true
    directoryState.cachedDocument = certifiedDocument
    directoryState.freshDocument = certifiedDocument
  })

  it('AC12 — a cutover passes the choke point on a fresh certified record, and the audit row carries the fresh digests', async () => {
    const aggregateId = uuidv7()
    const {envelope} = await signAuthorityEvent(dbA!, deliveryStore, {
      aggregateId,
      originNodeId: nodeAId,
      originKey: nodeAKey,
      actorPrincipalId,
      targetPrincipalId,
      eventType: 'authority.cutover',
    })
    const refetchBefore = directoryState.refetchCalls
    const engine = makeEngine()
    const results = await engine.deliverBatch(10)
    expect(results).toHaveLength(1)
    expect(results[0]!.outcome).toBe('acked')
    expect(posts).toBe(1)
    expect(directoryState.refetchCalls).toBeGreaterThanOrEqual(refetchBefore + 1)
    // The default audit sink wrote the decision to the proof table.
    const rows = await sql<{
      event_id: string
      event_kind: string
      subject_node_id: string
      decision: string
      reason: string | null
      record_digest: string | null
      directory_digest: string | null
    }>`
      SELECT event_id, event_kind, subject_node_id, decision, reason, record_digest, directory_digest
      FROM federation_authority_verifications WHERE event_id = ${envelope.event_id}
    `.execute(dbA!)
    expect(rows.rows).toHaveLength(1)
    expect(rows.rows[0]!.decision).toBe('allowed')
    expect(rows.rows[0]!.event_kind).toBe('cutover')
    expect(rows.rows[0]!.subject_node_id).toBe(nodeBId)
    expect(rows.rows[0]!.reason).toBeNull()
    expect(rows.rows[0]!.record_digest).toBe(`sha256:${manifestDigest(manifestB)}`)
    expect(rows.rows[0]!.directory_digest).toBe(certifiedDocument.digest)
  }, 60_000)

  it('AC12 — delegation acceptance and fencing go through the same choke point (one re-fetch each)', async () => {
    const kinds = ['identity.delegation.accepted', 'authority.fencing'] as const
    const aggregateIds = [uuidv7(), uuidv7()]
    const envelopes = []
    for (let i = 0; i < kinds.length; i += 1) {
      envelopes.push(
        await signAuthorityEvent(dbA!, deliveryStore, {
          aggregateId: aggregateIds[i]!,
          originNodeId: nodeAId,
          originKey: nodeAKey,
          actorPrincipalId,
          targetPrincipalId,
          eventType: kinds[i]!,
        }),
      )
    }
    const refetchBefore = directoryState.refetchCalls
    const engine = makeEngine()
    const results = await engine.deliverBatch(10)
    expect(results).toHaveLength(2)
    expect(results.every(result => result.outcome === 'acked')).toBe(true)
    expect(posts).toBe(2)
    expect(directoryState.refetchCalls).toBe(refetchBefore + 2)
    const rows = await sql<{event_kind: string; decision: string}>`
      SELECT event_kind, decision FROM federation_authority_verifications
      WHERE event_id IN (${sql.join(envelopes.map(({envelope}) => sql`${envelope.event_id}`))})
    `.execute(dbA!)
    expect(rows.rows).toHaveLength(2)
    expect(rows.rows.map(row => row.event_kind).sort()).toEqual(['delegation-acceptance', 'fencing'])
    expect(rows.rows.every(row => row.decision === 'allowed')).toBe(true)
  }, 60_000)

  it('AC12 — a stale cached record never authorises an event the fresh directory revoked', async () => {
    // The cached document still says certified; the fresh re-fetch says revoked.
    directoryState.freshDocument = buildDirectoryDocument(
      [
        buildRecord(nodeAId, manifestA),
        buildRecord(nodeBId, manifestB, {
          status: 'revoked',
          revoked_at: new Date().toISOString(),
          revocation_reason: 'key compromise report',
        }),
      ],
      masterKey,
    )
    const aggregateId = uuidv7()
    const {envelope} = await signAuthorityEvent(dbA!, deliveryStore, {
      aggregateId,
      originNodeId: nodeAId,
      originKey: nodeAKey,
      actorPrincipalId,
      targetPrincipalId,
      eventType: 'authority.cutover',
    })
    const engine = makeEngine()
    const results = await engine.deliverBatch(10)
    expect(results).toHaveLength(1)
    expect(results[0]!.outcome).toBe('dead')
    expect(results[0]!.detail).toMatch(/PEER_REVOKED/)
    expect(posts).toBe(0)
    const rows = await sql<{decision: string; reason: string | null; record_digest: string | null; directory_digest: string | null}>`
      SELECT decision, reason, record_digest, directory_digest
      FROM federation_authority_verifications WHERE event_id = ${envelope.event_id}
    `.execute(dbA!)
    expect(rows.rows).toHaveLength(1)
    expect(rows.rows[0]!.decision).toBe('denied')
    expect(rows.rows[0]!.reason).toBe('PEER_REVOKED')
    expect(rows.rows[0]!.record_digest).toBeNull()
    expect(rows.rows[0]!.directory_digest).toBe(directoryState.freshDocument.digest)
  }, 60_000)

  it('AC12 — a fresh suspension refuses the event the same way', async () => {
    directoryState.freshDocument = buildDirectoryDocument(
      [
        buildRecord(nodeAId, manifestA),
        buildRecord(nodeBId, manifestB, {
          status: 'suspended',
          suspended_at: new Date().toISOString(),
          suspension_reason: 'abuse report',
        }),
      ],
      masterKey,
    )
    const aggregateId = uuidv7()
    await signAuthorityEvent(dbA!, deliveryStore, {
      aggregateId,
      originNodeId: nodeAId,
      originKey: nodeAKey,
      actorPrincipalId,
      targetPrincipalId,
      eventType: 'authority.fencing',
    })
    const engine = makeEngine()
    const results = await engine.deliverBatch(10)
    expect(results).toHaveLength(1)
    expect(results[0]!.outcome).toBe('dead')
    expect(results[0]!.detail).toMatch(/PEER_SUSPENDED/)
    expect(posts).toBe(0)
  }, 60_000)

  it('AC10 — Master outage: authority writes fail closed, ordinary writes continue on a within-TTL record, no write opens on a stale record', async () => {
    directoryState.reachable = false
    // Authority event: the choke point's re-fetch fails → fail closed.
    const authorityAggregate = uuidv7()
    await signAuthorityEvent(dbA!, deliveryStore, {
      aggregateId: authorityAggregate,
      originNodeId: nodeAId,
      originKey: nodeAKey,
      actorPrincipalId,
      targetPrincipalId,
      eventType: 'authority.cutover',
    })
    const engine = makeEngine()
    const authorityResults = await engine.deliverBatch(10)
    expect(authorityResults).toHaveLength(1)
    expect(authorityResults[0]!.outcome).toBe('retried')
    expect(authorityResults[0]!.detail).toMatch(/DIRECTORY_UNREACHABLE/)
    expect(posts).toBe(0)
    // Ordinary delivery: the cached record is within TTL, so bounded
    // cached trust permits the write (local permitted operations continue).
    // The batch also re-claims the retried authority envelope (zero
    // backoff), which fails closed again — so assert by event id.
    const followAggregate = uuidv7()
    const {envelope: followEnvelope} = await signFollow(dbA!, outboxStore, deliveryStore, {
      aggregateId: followAggregate,
      originNodeId: nodeAId,
      originKey: nodeAKey,
      actorPrincipalId,
      targetPrincipalId,
    })
    const followResults = await engine.deliverBatch(10)
    expect(followResults.find(result => result.eventId === followEnvelope.event_id)?.outcome).toBe('acked')
    expect(followResults.find(result => result.eventId === authorityResults[0]!.eventId)?.outcome).toBe('retried')
    expect(posts).toBe(1)
    // The same outage, but the cached record is past expiry: no write opens.
    directoryState.cachedDocument = buildDirectoryDocument(
      [
        buildRecord(nodeAId, manifestA),
        buildRecord(nodeBId, manifestB, {
          record_expires_at: new Date(Date.now() - 1000).toISOString(),
        }),
      ],
      masterKey,
    )
    const staleAggregate = uuidv7()
    const {envelope: staleEnvelope} = await signFollow(dbA!, outboxStore, deliveryStore, {
      aggregateId: staleAggregate,
      originNodeId: nodeAId,
      originKey: nodeAKey,
      actorPrincipalId,
      targetPrincipalId,
    })
    const staleResults = await engine.deliverBatch(10)
    expect(staleResults.find(result => result.eventId === staleEnvelope.event_id)?.outcome).toBe('retried')
    expect(staleResults.find(result => result.eventId === staleEnvelope.event_id)?.detail).toMatch(
      /DIRECTORY_RECORD_EXPIRED/,
    )
    expect(posts).toBe(1)
    // Cleanup: the stale-record envelope stays retryable (zero backoff),
    // so remove its outbox row before the recovery batch — otherwise
    // the recovery batch would claim it alongside the authority event.
    const staleRows = await sql<{event_id: string}>`
      SELECT e.event_id FROM federation_outbox_envelopes e
      JOIN outbox_events o ON o.id = e.outbox_event_id
      WHERE o.aggregate_id = ${staleAggregate}
    `.execute(dbA!)
    for (const row of staleRows.rows) {
      await sql`DELETE FROM federation_outbox_envelopes WHERE event_id = ${row.event_id}`.execute(dbA!)
    }
    // The directory comes back: the retried authority event now delivers.
    directoryState.reachable = true
    directoryState.cachedDocument = certifiedDocument
    const recovered = await engine.deliverBatch(10)
    expect(recovered.find(result => result.eventId === authorityResults[0]!.eventId)?.outcome).toBe('acked')
    expect(posts).toBe(2)
  }, 120_000)

  it('AC10 — reads use a cached record within TTL and stop past expiry', () => {
    const fresh = buildRecord(nodeBId, manifestB)
    expect(checkCachedRecordForRead(fresh, new Date()).usable).toBe(true)
    const expired = buildRecord(nodeBId, manifestB, {
      record_expires_at: new Date(Date.now() - 1000).toISOString(),
    })
    const stopped = checkCachedRecordForRead(expired, new Date())
    expect(stopped.usable).toBe(false)
    expect(stopped.reason).toBe('RECORD_EXPIRED')
    expect(checkCachedRecordForRead(null, new Date()).usable).toBe(false)
    // The choke point itself refuses a bad Master signature wholesale.
    return expect(
      verifyBeforeAuthorityEvent({
        eventKind: 'cutover',
        eventId: uuidv7(),
        subjectNodeId: nodeBId,
        fetchFreshDirectory: () => ({
          document: {...certifiedDocument, signature: 'AAAA'},
          manifests: manifests(),
          trustRoots,
        }),
        now: new Date(),
      }),
    ).resolves.toMatchObject({allowed: false, reason: 'BAD_MASTER_SIGNATURE'})
  })

  it('AC4 — a revocation published by the directory is visible to a conformant peer on its next re-check, inside the 24h bound', async () => {
    const publishedAt = Date.now()
    directoryState.freshDocument = buildDirectoryDocument(
      [
        buildRecord(nodeAId, manifestA),
        buildRecord(nodeBId, manifestB, {
          status: 'revoked',
          revoked_at: new Date(publishedAt).toISOString(),
          revocation_reason: 'key compromise report',
        }),
      ],
      masterKey,
    )
    const aggregateId = uuidv7()
    await signAuthorityEvent(dbA!, deliveryStore, {
      aggregateId,
      originNodeId: nodeAId,
      originKey: nodeAKey,
      actorPrincipalId,
      targetPrincipalId,
      eventType: 'authority.cutover',
    })
    const engine = makeEngine()
    const results = await engine.deliverBatch(10)
    expect(results).toHaveLength(1)
    expect(results[0]!.outcome).toBe('dead')
    expect(results[0]!.detail).toMatch(/PEER_REVOKED/)
    expect(posts).toBe(0)
    // The re-check rule, not a push channel, is the proof: the
    // revocation was visible within milliseconds of publication — far
    // inside the 24h bound.
    const visibleWithinMs = Date.now() - publishedAt
    expect(visibleWithinMs).toBeLessThan(5000)
    // The bound itself is the record TTL: no conformant peer trusts a
    // record longer than 24h after issuance, so a revocation is visible
    // to every peer within 24h even if it never re-checks early.
    const record = directoryState.freshDocument.records.find(item => item.node_id === nodeBId)!
    const ttlMs = new Date(record.record_expires_at).getTime() - new Date(record.registered_at).getTime()
    expect(ttlMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000)
    const docTtlMs =
      new Date(directoryState.freshDocument.expires_at).getTime() -
      new Date(directoryState.freshDocument.issued_at).getTime()
    expect(docTtlMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000)
    console.log(
      `GF-D06-MEASUREMENT pull-recheck ${JSON.stringify({visibleWithinMs, recordTtlMs: ttlMs, documentTtlMs: docTtlMs, boundMs: 24 * 60 * 60 * 1000})}`,
    )
  }, 60_000)

  it('AC8 — the engine enforces the durable sender quota before POST, and fails closed when the store is down', async () => {
    const pool = new pg.Pool({connectionString: urlA, max: 5})
    try {
      const senderStore = new DurableQuotaStore(async (text, parameters) => {
        const result = await pool.query(text, parameters as unknown[])
        return {rows: result.rows as Array<Record<string, unknown>>}
      })
      const aggregateId = uuidv7()
      await signFollow(dbA!, outboxStore, deliveryStore, {
        aggregateId,
        originNodeId: nodeAId,
        originKey: nodeAKey,
        actorPrincipalId,
        targetPrincipalId,
      })
      // Queue before fixing the clock so the envelope is due. The real bucket
      // replenishes a token every 100 ms, including time spent waiting on SQL.
      const now = new Date()
      for (let i = 0; i < 20; i += 1) {
        expect((await senderStore.tryConsume('sender', nodeBId, now)).allowed).toBe(true)
      }
      const engine = makeEngine({senderQuotaStore: senderStore, now: () => now})
      const results = await engine.deliverBatch(10)
      expect(results).toHaveLength(1)
      expect(results[0]!.outcome).toBe('retried')
      expect(results[0]!.detail).toMatch(/QUOTA_EXCEEDED/)
      expect(posts).toBe(0)
      // The store going down fails closed too: retryable, never dead, no POST.
      const downStore = new DurableQuotaStore(async () => {
        throw new Error('connection refused (simulated store outage)')
      })
      const aggregateId2 = uuidv7()
      await signFollow(dbA!, outboxStore, deliveryStore, {
        aggregateId: aggregateId2,
        originNodeId: nodeAId,
        originKey: nodeAKey,
        actorPrincipalId,
        targetPrincipalId,
      })
      const downEngine = makeEngine({senderQuotaStore: downStore})
      const downResults = await downEngine.deliverBatch(10)
      // Both pending envelopes (the quota-exhausted one and the fresh
      // one) are claimed and both fail closed on the down store.
      expect(downResults).toHaveLength(2)
      expect(downResults.every(result => result.outcome === 'retried')).toBe(true)
      expect(downResults.every(result => result.detail.includes('QUOTA_STORE_UNAVAILABLE'))).toBe(true)
      expect(posts).toBe(0)
      // Cleanup: the two retried envelopes stay pending (zero backoff),
      // so remove their outbox rows — otherwise later tests claim them.
      for (const aggregate of [aggregateId, aggregateId2]) {
        const rows = await sql<{event_id: string}>`
          SELECT e.event_id FROM federation_outbox_envelopes e
          JOIN outbox_events o ON o.id = e.outbox_event_id
          WHERE o.aggregate_id = ${aggregate}
        `.execute(dbA!)
        for (const row of rows.rows) {
          await sql`DELETE FROM federation_outbox_envelopes WHERE event_id = ${row.event_id}`.execute(dbA!)
        }
      }
      await sql`DELETE FROM federation_quota_buckets WHERE scope = 'sender' AND peer_node_id = ${nodeBId}`.execute(dbA!)
    } finally {
      await pool.end()
    }
  }, 60_000)

  it('AC8 — at most 4 concurrent deliveries to one peer are ever in flight', async () => {
    // Deterministic synchronisation, no fixed timings. The previous
    // version launched eight batches 15ms apart against a 300ms POST
    // block and assumed each claim UPDATE was visible before the next
    // batch's SELECT. Nothing guaranteed that: claimDue selects one
    // candidate and, if its atomic UPDATE loses to a concurrent batch,
    // returns empty without reselecting, so a slow claim made batches
    // return [] and the result count flaked (8 expected, 5 or 6 got).
    // Here the POST handler itself is the barrier: it records every
    // entry, notifies waiters, and holds until the test releases it.
    let entries = 0
    let inFlight = 0
    let maxInFlight = 0
    let releaseBarrier: () => void = () => undefined
    const barrier = new Promise<void>(resolve => {
      releaseBarrier = resolve
    })
    const entryWaiters = new Set<() => void>()
    // Waiting for handler entries fails by throwing on timeout, never
    // by silently proceeding with fewer deliveries than the test needs.
    const waitForEntries = async (target: number) => {
      if (entries >= target) return
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const check = () => {
          if (entries < target) return
          if (timer) clearTimeout(timer)
          entryWaiters.delete(check)
          resolve()
        }
        timer = setTimeout(() => {
          entryWaiters.delete(check)
          reject(new Error(`timed out waiting for ${target} POST handler entries; saw ${entries}`))
        }, 10_000)
        entryWaiters.add(check)
        check()
      })
    }
    const barrierPost: PostFrame = async (peer, body, nonce) => {
      entries += 1
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      for (const waiter of [...entryWaiters]) waiter()
      try {
        await barrier
        return createSafePeerPost()(peer, body, nonce)
      } finally {
        inFlight -= 1
      }
    }
    const aggregateIds = Array.from({length: 8}, () => uuidv7())
    for (const aggregateId of aggregateIds) {
      await signFollow(dbA!, outboxStore, deliveryStore, {
        aggregateId,
        originNodeId: nodeAId,
        originKey: nodeAKey,
        actorPrincipalId,
        targetPrincipalId,
      })
    }
    // Long retry delay for this test only: a cap-refused envelope is
    // reset to pending by markRetry, and with the harness's zero backoff
    // it would be due again immediately, so the next refused batch could
    // reselect the same envelope. With an hour's delay each refused
    // envelope stays not-due until the test makes it due explicitly.
    const engine = makeEngine({postFrame: barrierPost, retryDelayMs: () => 60 * 60_000})
    type Batch = Awaited<ReturnType<typeof engine.deliverBatch>>
    const held: Promise<Batch>[] = []
    const refused: Batch = []
    let heldSettled: PromiseSettledResult<Batch>[] = []
    try {
      // Launch the first four batches one at a time, waiting after each
      // until the POST handler has been entered that many times. Handler
      // entry proves that batch's claim UPDATE completed and the engine
      // counted it toward the cap (inFlightByPeer is incremented before
      // postFrame), so the next SELECT cannot pick the same envelope and
      // four deliveries end up genuinely held in the handler at once.
      for (let target = 1; target <= 4; target += 1) {
        held.push(engine.deliverBatch(1))
        await waitForEntries(target)
      }
      expect(inFlight).toBe(4)
      // While the barrier is still held, four more batches must each
      // claim a distinct remaining envelope and be refused by the
      // max-concurrent cap before any POST.
      for (let i = 0; i < 4; i += 1) {
        const batch = await engine.deliverBatch(1)
        expect(batch).toHaveLength(1)
        expect(batch[0]!.outcome).toBe('retried')
        expect(batch[0]!.detail).toContain(
          `QUOTA_EXCEEDED: Max 4 concurrent deliveries to peer ${nodeBId} in flight`,
        )
        refused.push(batch[0]!)
      }
      expect(new Set(refused.map(result => result.eventId)).size).toBe(4)
      expect(entries).toBe(4)
    } finally {
      // Release and settle even when an assertion above failed, so held
      // deliveries can never hang the suite.
      releaseBarrier()
      heldSettled = await Promise.allSettled(held)
    }
    const heldResults: Batch = []
    for (const settled of heldSettled) {
      if (settled.status === 'rejected') throw settled.reason
      heldResults.push(...settled.value)
    }
    expect(heldResults).toHaveLength(4)
    expect(heldResults.every(result => result.outcome === 'acked')).toBe(true)
    expect(new Set(heldResults.map(result => result.eventId)).size).toBe(4)
    expect(
      heldResults.some(heldResult => refused.some(result => result.eventId === heldResult.eventId)),
    ).toBe(false)
    expect([...heldResults, ...refused]).toHaveLength(8)
    expect(maxInFlight).toBeLessThanOrEqual(4)
    expect(maxInFlight).toBe(4)
    // The four refused by the cap are not due under the long retry
    // delay; make exactly those event IDs due again and they deliver on
    // the next batch. The released barrier lets the follow-up POSTs
    // through, and follow-up delivery is sequential.
    const dueAgain = await sql`
      UPDATE federation_delivery_state
      SET next_attempt_at = ${new Date(Date.now() - 1_000)}
      WHERE event_id IN (${sql.join(refused.map(result => sql`${result.eventId}`))})
    `.execute(dbA!)
    expect(Number(dueAgain.numAffectedRows ?? 0)).toBe(4)
    const followUp = await engine.deliverBatch(10)
    expect(followUp).toHaveLength(4)
    expect(followUp.every(result => result.outcome === 'acked')).toBe(true)
    expect(new Set(followUp.map(result => result.eventId))).toEqual(
      new Set(refused.map(result => result.eventId)),
    )
    expect(maxInFlight).toBe(4)
  }, 60_000)
})
