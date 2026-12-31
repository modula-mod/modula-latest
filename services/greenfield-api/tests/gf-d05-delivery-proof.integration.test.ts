import {createHash, generateKeyPairSync} from 'node:crypto'
import {readFileSync, readdirSync} from 'node:fs'
import {createServer as createHttpServer, type Server} from 'node:http'
import {sql} from 'kysely'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {FederationOutboxStore} from '../src/federation/outbox-store.js'
import {FederationInboxStore} from '../src/federation/inbox-store.js'
import {FederationDeliveryStore} from '../src/federation/delivery-store.js'
import {FederationDeliveryEngine} from '../src/federation/delivery-engine.js'
import {createSafePeerPost, type PostFrame} from '../src/federation/peer-post.js'
import {
  FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES,
  buildAck,
  manifestDigest,
  payloadDigest,
  signPayloadBinding,
  verifyAck,
  verifyManifest,
  type DirectoryDocument,
  type DirectoryRecord,
  type DiscoveryRecord,
  type MasterTrustRoot,
  type NodeManifest,
} from '@modula/greenfield-federation-delivery'
import {
  canonicalSignableBytes,
  ed25519Sign,
  mintNodeId,
  mintPrincipalId,
  publicKeyDerBase64,
  uuidv7,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'

/**
 * GF-D05-01 two-node delivery proof (AC1–AC10).
 *
 * Two disposable databases (node A sender, node B receiver), two local
 * proof nodes on loopback, real HTTP delivery between them. Skipped
 * without MODULA_TEST_DATABASE_URL + MODULA_TEST_ADMIN_DATABASE_URL
 * (the admin URL creates the second database, gubic-play pattern).
 * Runs in CI via the migration-validation job's explicit list with the
 * zero-skip guard — NOT via the plain `pnpm api:test` job, which has no
 * database.
 */

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = baseDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function makeKey(keyId: string, purpose: 'NODE_IDENTITY' | 'IDENTITY_DELEGATION' = 'NODE_IDENTITY', state: 'ACTIVE' | 'ROTATED' | 'REVOKED' = 'ACTIVE') {
  const pair = generateKeyPairSync('ed25519')
  const descriptor: GreenfieldKeyDescriptor = {
    keyId,
    purpose,
    algorithm: 'Ed25519',
    publicKeyDerBase64: publicKeyDerBase64(pair.publicKey),
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: null,
    state,
    rotatedFromKeyId: null,
    rotatedAt: null,
  }
  return {pair, descriptor}
}

type NodeFixture = {
  nodeId: string
  key: ReturnType<typeof makeKey>
  manifest: NodeManifest
  principalId: string
}

function buildManifest(nodeId: string, key: ReturnType<typeof makeKey>, apiBaseUrl: string): NodeManifest {
  const issuedAt = new Date(Date.now() - 3600_000)
  const expiresAt = new Date(issuedAt.getTime() + 7 * 24 * 3600_000 - 3600_000)
  const payload = {
    protocol_version: 'greenfield-node-manifest/1.0' as const,
    node_id: nodeId,
    short_name: nodeId === '' ? 'proof-x' : `proof-${nodeId.slice(-4)}`,
    key_id: key.descriptor.keyId,
    operator: {name: 'Test Operator', contact: 'operator@test.modula'},
    api_base_url: apiBaseUrl,
    tls_fingerprint: null,
    key_directory: {nodeId, keys: [key.descriptor]},
    capabilities: {
      protocol_versions: ['gf-fed-1.0'],
      domains: ['profile', 'posts', 'follows'],
      max_envelope_bytes: FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES,
      relay_supported: false,
      mailbox: false,
      live_streaming: false,
    },
    release_sha: '0000000000000000000000000000000000000000',
    issued_at: issuedAt.toISOString(),
    expires_at: expiresAt.toISOString(),
    previous_manifest_hash: null,
    local_proof: true,
  }
  const digest = sha256Hex(canonicalJsonStringify(payload))
  const signature = ed25519Sign(key.pair.privateKey, canonicalSignableBytes(payload))
  return {...payload, digest, signature}
}

function buildRecord(nodeId: string, manifest: NodeManifest, overrides: Partial<DirectoryRecord> = {}): DirectoryRecord {
  const now = new Date()
  return {
    node_id: nodeId,
    short_name: manifest.short_name,
    manifest_digest: `sha256:${manifestDigest(manifest)}`,
    manifest_expires_at: manifest.expires_at,
    status: 'certified',
    trust_level: 'certified',
    operator: {name: 'Test Operator', contact: 'operator@test.modula'},
    api_base_url: manifest.api_base_url,
    capabilities: manifest.capabilities,
    registered_at: now.toISOString(),
    certified_at: now.toISOString(),
    suspended_at: null,
    suspension_reason: null,
    revoked_at: null,
    revocation_reason: null,
    retired_at: null,
    record_expires_at: new Date(now.getTime() + 24 * 3600_000).toISOString(),
    ...overrides,
  }
}

function buildDirectoryDocument(
  records: DirectoryRecord[],
  master: ReturnType<typeof makeKey>,
  overrides: Partial<DirectoryDocument> = {},
): DirectoryDocument {
  const now = new Date()
  const payload = {
    protocol_version: 'greenfield-directory-document/1.0' as const,
    records,
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 24 * 3600_000).toISOString(),
    signer_key_id: master.descriptor.keyId,
    ...overrides,
  }
  const digest = sha256Hex(canonicalJsonStringify(payload))
  const signature = ed25519Sign(master.pair.privateKey, canonicalSignableBytes(payload))
  return {...payload, digest, signature}
}

function buildDiscoveryRecord(
  principalId: string,
  homeNodeId: string,
  manifest: NodeManifest,
  master: ReturnType<typeof makeKey>,
  overrides: Partial<DiscoveryRecord> = {},
): DiscoveryRecord {
  const now = new Date()
  const payload = {
    protocol_version: 'greenfield-discovery-record/1.0' as const,
    principal_id: principalId,
    home_node_id: homeNodeId,
    authority_epoch: 1,
    node_api_base_url: manifest.api_base_url,
    node_manifest_digest: `sha256:${manifestDigest(manifest)}`,
    capabilities: manifest.capabilities,
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 24 * 3600_000).toISOString(),
    signer_key_id: master.descriptor.keyId,
    ...overrides,
  }
  const digest = sha256Hex(canonicalJsonStringify(payload))
  const signature = ed25519Sign(master.pair.privateKey, canonicalSignableBytes(payload))
  return {...payload, digest, signature}
}

describeIfDb.sequential('GF-D05-01 authenticated two-node event delivery proof', () => {
  const dbNameA = `modula_d05_a_${process.pid}_${Date.now()}`
  const dbNameB = `modula_d05_b_${process.pid}_${Date.now()}`
  const urlFor = (name: string) => {
    const url = new URL(baseDatabaseUrl!)
    url.pathname = `/${name}`
    return url.toString()
  }
  let dbA: ModulaDb | undefined
  let dbB: ModulaDb | undefined
  let serverB: Server | undefined
  let portB = 0

  const outboxStore = new FederationOutboxStore()
  const deliveryStore = new FederationDeliveryStore()
  const nodeAKey = makeKey('d05-node-a-key')
  const nodeBKey = makeKey('d05-node-b-key')
  const masterKey = makeKey('d05-master-key')
  const trustRoots: MasterTrustRoot[] = [
    {keyId: 'd05-master-key', publicKeyDerBase64: masterKey.descriptor.publicKeyDerBase64},
  ]
  const nodeAId = mintNodeId()
  const nodeBId = mintNodeId()
  const targetPrincipalId = mintPrincipalId()
  const actorPrincipalId = mintPrincipalId()
  let manifestA: NodeManifest
  let manifestB: NodeManifest
  let inboxStoreB: FederationInboxStore
  let directoryDocument: DirectoryDocument
  let discoveryForTarget: DiscoveryRecord
  const discoveries = new Map<string, DiscoveryRecord>()

  async function startReceiver(): Promise<number> {
    const server = createHttpServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/federation/inbox') {
        res.writeHead(404, {'content-type': 'application/json'})
        res.end(JSON.stringify({reason: 'NOT_FOUND', detail: 'unknown route'}))
        return
      }
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', async () => {
        const rawBody = Buffer.concat(chunks)
        try {
          const result = await inboxStoreB.receive({
            rawBody,
            peerNodeId: nodeAId,
            keyDirectory: {nodeId: nodeAId, keys: [nodeAKey.descriptor]},
          })
          if (result.outcome === 'acked') {
            res.writeHead(200, {'content-type': 'application/json'})
            res.end(JSON.stringify(result.ack))
          } else {
            res.writeHead(result.status, {'content-type': 'application/json'})
            res.end(JSON.stringify({reason: result.reason, detail: result.detail}))
          }
        } catch (error) {
          res.writeHead(500, {'content-type': 'application/json'})
          res.end(JSON.stringify({reason: 'INTERNAL', detail: error instanceof Error ? error.message : String(error)}))
        }
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Receiver did not bind a port')
    serverB = server
    return address.port
  }

  async function stopReceiver(): Promise<void> {
    if (!serverB) return
    serverB.closeAllConnections?.()
    await new Promise<void>(resolve => serverB!.close(() => resolve()))
    serverB = undefined
  }

  function makeEngine(overrides: {
    document?: DirectoryDocument
    manifests?: Map<string, NodeManifest>
    discover?: (principalId: string) => DiscoveryRecord | null
    postFrame?: PostFrame
  } = {}) {
    // Evaluated per batch, not at construction: the proof rebuilds the
    // directory/discovery when the receiver restarts on a new port, and
    // the engine must pick the fresh documents up (D05-4).
    return new FederationDeliveryEngine({
      db: dbA!,
      deliveryStore,
      loadPeerDirectory: () => ({
        document: overrides.document ?? directoryDocument,
        manifests: overrides.manifests ?? new Map([[nodeAId, manifestA], [nodeBId, manifestB]]),
        trustRoots,
      }),
      discoverHomeNode: overrides.discover ?? (principalId => discoveries.get(principalId) ?? null),
      postFrame: overrides.postFrame ?? createSafePeerPost(),
      retryDelayMs: () => 0,
    })
  }

  async function signFollow(aggregateId: string, targetPrincipal = targetPrincipalId, payloadExtra: Record<string, unknown> = {}) {
    const payload = {
      type: 'notification.follow',
      actor_principal_id: actorPrincipalId,
      target_principal_id: targetPrincipal,
      followed_at: new Date().toISOString(),
      ...payloadExtra,
    }
    return dbA!.transaction().execute(async trx => {
      const outboxEventId = `outbox-${uuidv7()}`
      await trx
        .insertInto('outbox_events')
        .values({
          id: outboxEventId,
          event_type: 'notification.follow',
          aggregate_type: 'test-aggregate',
          aggregate_id: aggregateId,
          payload,
          created_at: new Date(),
          published_at: null,
          attempt_count: 0,
          last_error: null,
        })
        .execute()
      const envelope = await outboxStore.signAndStore(trx, {
        outboxEventId,
        eventType: 'notification.follow',
        aggregateId,
        principalId: actorPrincipalId,
        originNodeId: nodeAId,
        privacyClassification: 'public',
        privateKey: nodeAKey.pair.privateKey,
        keyDescriptor: nodeAKey.descriptor,
      })
      await deliveryStore.bindPayload(trx, envelope.event_id, payload, nodeAKey.pair.privateKey, nodeAKey.descriptor)
      return {envelope, payload}
    })
  }

  async function appliedOnB(aggregateId: string): Promise<{event_id: string; sequence: number}[]> {
    const result = await sql<{event_id: string; sequence: number}>`
      SELECT event_id, sequence FROM federation_inbox_applied WHERE aggregate_id = ${aggregateId} ORDER BY sequence ASC
    `.execute(dbB!)
    return result.rows
  }

  beforeAll(async () => {
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`CREATE DATABASE "${dbNameA}" OWNER modula_migrator`)
    await admin.query(`CREATE DATABASE "${dbNameB}" OWNER modula_migrator`)
    await admin.end()
    await migrateUp(urlFor(dbNameA))
    await migrateUp(urlFor(dbNameB))
    dbA = createDb(urlFor(dbNameA))
    dbB = createDb(urlFor(dbNameB))
    for (const db of [dbA, dbB]) {
      const ddl1 = readFileSync(
        new URL('../../../packages/greenfield-federation/sql/001_federation_outbox_envelopes.sql', import.meta.url),
        'utf8',
      )
      const ddl2 = readFileSync(
        new URL('../../../packages/greenfield-federation-delivery/sql/002_federation_delivery.sql', import.meta.url),
        'utf8',
      )
      await sql.raw(ddl1).execute(db)
      await sql.raw(ddl2).execute(db)
    }
    // Receiver first (its port goes into the manifest), then fixtures.
    portB = await startReceiver()
    manifestA = buildManifest(nodeAId, nodeAKey, 'http://127.0.0.1:4119')
    manifestB = buildManifest(nodeBId, nodeBKey, `http://127.0.0.1:${portB}`)
    inboxStoreB = new FederationInboxStore(dbB, new FederationOutboxStore(), {
      ackSigner: ({eventId, transportNonce, receivedAt}) =>
        buildAck(
          {eventId, receiverNodeId: nodeBId, transportNonce, receivedAt: receivedAt.toISOString()},
          nodeBKey.pair.privateKey,
          nodeBKey.descriptor,
        ),
    })
    directoryDocument = buildDirectoryDocument(
      [buildRecord(nodeAId, manifestA), buildRecord(nodeBId, manifestB)],
      masterKey,
    )
    discoveryForTarget = buildDiscoveryRecord(targetPrincipalId, nodeBId, manifestB, masterKey)
    discoveries.set(targetPrincipalId, discoveryForTarget)
  }, 120_000)

  afterAll(async () => {
    await stopReceiver().catch(() => undefined)
    await dbA?.destroy()
    await dbB?.destroy()
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    for (const name of [dbNameA, dbNameB]) {
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name])
      await admin.query(`DROP DATABASE "${name}"`)
    }
    await admin.end()
  })

  it('AC1 — outage/retry: receiver killed mid-stream, sender queues, delivery completes exactly once, in order', async () => {
    const aggregateId = uuidv7()
    await signFollow(aggregateId)
    await signFollow(aggregateId)
    await signFollow(aggregateId)
    // Kill the receiver: delivery must fail retryably and queue.
    await stopReceiver()
    const engine = makeEngine()
    const failed = await engine.deliverBatch(10)
    expect(failed).toHaveLength(1)
    expect(failed[0]!.outcome).toBe('retried')
    expect(failed[0]!.detail).toMatch(/TRANSPORT_ERROR/)
    expect(await appliedOnB(aggregateId)).toHaveLength(0)
    // Restore the receiver on the same port and deliver again.
    portB = await startReceiver().then(async port => {
      // startReceiver binds a fresh port; re-point the manifest only if the
      // port changed — the proof re-resolves the peer per batch, so rebuild
      // the directory/discovery for the new port when it differs.
      if (port !== portB) {
        manifestB = buildManifest(nodeBId, nodeBKey, `http://127.0.0.1:${port}`)
        directoryDocument = buildDirectoryDocument(
          [buildRecord(nodeAId, manifestA), buildRecord(nodeBId, manifestB)],
          masterKey,
        )
        discoveryForTarget = buildDiscoveryRecord(targetPrincipalId, nodeBId, manifestB, masterKey)
        discoveries.set(targetPrincipalId, discoveryForTarget)
      }
      return port
    })
    const first = await engine.deliverBatch(10)
    expect(first).toHaveLength(1)
    expect(first[0]!.outcome).toBe('acked')
    const second = await engine.deliverBatch(10)
    expect(second[0]!.outcome).toBe('acked')
    const third = await engine.deliverBatch(10)
    expect(third[0]!.outcome).toBe('acked')
    expect(await engine.deliverBatch(10)).toHaveLength(0)
    const applied = await appliedOnB(aggregateId)
    expect(applied.map(row => row.sequence)).toEqual([1, 2, 3])
    const received = await inboxStoreB.listReceived(aggregateId)
    expect(received.map(row => row.status)).toEqual(['applied', 'applied', 'applied'])
  }, 60_000)

  it('AC5/AC9 — an acked-but-held envelope is received, not applied, until the gap fills', async () => {
    const aggregateId = uuidv7()
    const first = await signFollow(aggregateId)
    const second = await signFollow(aggregateId)
    // Bypass the engine and POST sequence 2 first: the receiver acks
    // receipt but holds it (gap), and the sender must not call it applied.
    const nonce2 = 'BBBBBBBBBBBBBBBBBBBBBB'
    const frame2 = {
      protocol_version: 'gf-fed-1.0' as const,
      envelope: second.envelope,
      payload: second.payload,
      payload_digest: payloadDigest(second.payload),
      payload_signature: signPayloadBinding(
        second.envelope.event_id,
        payloadDigest(second.payload),
        nodeAKey.pair.privateKey,
        nodeAKey.descriptor,
      ),
      transport_nonce: nonce2,
    }
    const response = await fetch(`http://127.0.0.1:${portB}/v1/federation/inbox`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(frame2),
    })
    expect(response.status).toBe(200)
    const ack = (await response.json()) as {event_id: string; receiver_node_id: string; transport_nonce: string}
    // The ack is signed and names the event + receiver + nonce (AC5).
    const verified = verifyAck(
      ack,
      {nodeId: nodeBId, keys: [nodeBKey.descriptor]},
      {eventId: second.envelope.event_id, receiverNodeId: nodeBId, transportNonce: nonce2},
      new Date(),
    )
    expect(verified.valid).toBe(true)
    expect(await appliedOnB(aggregateId)).toHaveLength(0)
    expect((await inboxStoreB.getReceived(second.envelope.event_id))?.status).toBe('held')
    // Deliver sequence 1 through the engine: it applies, and the held
    // envelope drains behind it, in order.
    const engine = makeEngine()
    const delivered = await engine.deliverBatch(10)
    expect(delivered.find(result => result.eventId === first.envelope.event_id)?.outcome).toBe('acked')
    const applied = await appliedOnB(aggregateId)
    expect(applied.map(row => row.sequence)).toEqual([1, 2])
  }, 60_000)

  it('AC2 — replay is a duplicate and forgery is rejected, never applied', async () => {
    const aggregateId = uuidv7()
    const {envelope, payload} = await signFollow(aggregateId)
    const engine = makeEngine()
    const delivered = await engine.deliverBatch(10)
    expect(delivered.find(result => result.eventId === envelope.event_id)?.outcome).toBe('acked')
    expect(await appliedOnB(aggregateId)).toHaveLength(1)
    // Replay the identical frame: duplicate ack, still applied once.
    const frame = {
      protocol_version: 'gf-fed-1.0' as const,
      envelope,
      payload,
      payload_digest: payloadDigest(payload),
      payload_signature: signPayloadBinding(
        envelope.event_id,
        payloadDigest(payload),
        nodeAKey.pair.privateKey,
        nodeAKey.descriptor,
      ),
      transport_nonce: 'CCCCCCCCCCCCCCCCCCCCCC',
    }
    const replay = await fetch(`http://127.0.0.1:${portB}/v1/federation/inbox`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(frame),
    })
    expect(replay.status).toBe(200)
    expect(await appliedOnB(aggregateId)).toHaveLength(1)
    // Forged envelope: signed by an unknown key, with a digest that
    // matches its own canonical form — so verification fails on the
    // signature (BAD_SIGNATURE), not on the digest. The payload binding
    // is valid for the forged event id, so the frame check passes first.
    const forger = makeKey('forger-key')
    const forgedEventId = uuidv7()
    const forgedUnsigned = {
      protocol_version: envelope.protocol_version,
      event_id: forgedEventId,
      origin_node_id: envelope.origin_node_id,
      principal_id: envelope.principal_id,
      aggregate_id: envelope.aggregate_id,
      sequence_or_clock: envelope.sequence_or_clock,
      expiry: envelope.expiry,
      privacy_classification: envelope.privacy_classification,
    }
    const forgedEnvelope = {
      ...forgedUnsigned,
      digest: sha256Hex(canonicalJsonStringify(forgedUnsigned)),
      signature: ed25519Sign(forger.pair.privateKey, canonicalSignableBytes(forgedUnsigned)),
    }
    const forgedFrame = {
      protocol_version: 'gf-fed-1.0' as const,
      envelope: forgedEnvelope,
      payload,
      payload_digest: payloadDigest(payload),
      payload_signature: signPayloadBinding(
        forgedEventId,
        payloadDigest(payload),
        nodeAKey.pair.privateKey,
        nodeAKey.descriptor,
      ),
      transport_nonce: 'DDDDDDDDDDDDDDDDDDDDDD',
    }
    const forged = await fetch(`http://127.0.0.1:${portB}/v1/federation/inbox`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(forgedFrame),
    })
    expect(forged.status).toBe(400)
    expect(((await forged.json()) as {reason: string}).reason).toBe('BAD_SIGNATURE')
    expect(await inboxStoreB.getReceived(forgedEnvelope.event_id)).toBeNull()
    // Expired envelope: cryptographically fine, rejected on expiry.
    const expired = await dbA!.transaction().execute(async trx => {
      const outboxEventId = `outbox-${uuidv7()}`
      await trx
        .insertInto('outbox_events')
        .values({
          id: outboxEventId,
          event_type: 'notification.follow',
          aggregate_type: 'test-aggregate',
          aggregate_id: aggregateId,
          payload,
          created_at: new Date(),
          published_at: null,
          attempt_count: 0,
          last_error: null,
        })
        .execute()
      return outboxStore.signAndStore(trx, {
        outboxEventId,
        eventType: 'notification.follow',
        aggregateId,
        principalId: actorPrincipalId,
        originNodeId: nodeAId,
        privacyClassification: 'public',
        privateKey: nodeAKey.pair.privateKey,
        keyDescriptor: nodeAKey.descriptor,
        expiry: new Date(Date.now() - 1000).toISOString(),
      })
    })
    const expiredFrame = {
      protocol_version: 'gf-fed-1.0' as const,
      envelope: expired,
      payload,
      payload_digest: payloadDigest(payload),
      payload_signature: signPayloadBinding(
        expired.event_id,
        payloadDigest(payload),
        nodeAKey.pair.privateKey,
        nodeAKey.descriptor,
      ),
      transport_nonce: 'EEEEEEEEEEEEEEEEEEEEEE',
    }
    const expiredResponse = await fetch(`http://127.0.0.1:${portB}/v1/federation/inbox`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(expiredFrame),
    })
    expect(expiredResponse.status).toBe(400)
    expect(((await expiredResponse.json()) as {reason: string}).reason).toBe('EXPIRED')
    // Cleanup: the expired envelope was never delivered and has no payload
    // binding; remove its outbox row so later tests see only their own
    // envelopes (claimDue is first-per-aggregate over the shared outbox).
    await sql`DELETE FROM federation_outbox_envelopes WHERE event_id = ${expired.event_id}`.execute(dbA!)
  }, 60_000)

  it('AC4 — a payload tampered in transit is detected before application and dead-lettered', async () => {
    const aggregateId = uuidv7()
    const {envelope} = await signFollow(aggregateId)
    let posts = 0
    const tamperingPost: PostFrame = async (peer, body, nonce) => {
      posts += 1
      const parsed = JSON.parse(body) as {payload: Record<string, unknown>}
      parsed.payload = {...parsed.payload, actor_principal_id: mintPrincipalId()}
      return createSafePeerPost()(peer, JSON.stringify(parsed), nonce)
    }
    const engine = makeEngine({postFrame: tamperingPost})
    const results = await engine.deliverBatch(10)
    expect(posts).toBe(1)
    expect(results[0]!.outcome).toBe('dead')
    expect(results[0]!.detail).toMatch(/PAYLOAD_DIGEST_MISMATCH/)
    expect(await appliedOnB(aggregateId)).toHaveLength(0)
    const dead = await deliveryStore.listDeadLetters(dbA!)
    const letter = dead.find(row => row.event_id === envelope.event_id)
    expect(letter).toBeDefined()
    expect(letter!.reason).toBe('PAYLOAD_DIGEST_MISMATCH')
    expect((letter!.original_frame as {envelope: {event_id: string}}).envelope.event_id).toBe(envelope.event_id)
  }, 60_000)

  it('AC8 — trust gating: a suspended peer is refused before any POST', async () => {
    const aggregateId = uuidv7()
    await signFollow(aggregateId)
    let posts = 0
    const countingPost: PostFrame = async (peer, body, nonce) => {
      posts += 1
      return createSafePeerPost()(peer, body, nonce)
    }
    const suspendedDocument = buildDirectoryDocument(
      [
        buildRecord(nodeAId, manifestA),
        buildRecord(nodeBId, manifestB, {status: 'suspended', suspension_reason: 'abuse report'}),
      ],
      masterKey,
    )
    const engine = makeEngine({document: suspendedDocument, postFrame: countingPost})
    const results = await engine.deliverBatch(10)
    expect(results[0]!.outcome).toBe('dead')
    expect(results[0]!.detail).toMatch(/PEER_SUSPENDED/)
    expect(posts).toBe(0)
    // An expired discovery record refuses writes (retryable, not terminal).
    const expiredDiscovery = buildDiscoveryRecord(targetPrincipalId, nodeBId, manifestB, masterKey, {
      expires_at: new Date(Date.now() - 1000).toISOString(),
    })
    const engine2 = makeEngine({discover: () => expiredDiscovery})
    const aggregateId2 = uuidv7()
    const secondFollow = await signFollow(aggregateId2)
    const results2 = await engine2.deliverBatch(10)
    expect(results2[0]!.outcome).toBe('retried')
    expect(results2[0]!.detail).toMatch(/EXPIRED/)
    // Cleanup: the expired-discovery envelope stays retryable (zero
    // backoff in this proof), so remove its outbox row — otherwise the
    // next test's deliverBatch would claim it alongside its own envelope.
    await sql`DELETE FROM federation_outbox_envelopes WHERE event_id = ${secondFollow.envelope.event_id}`.execute(dbA!)
    // A correctly signed but not-yet-in-force discovery record also
    // refuses writes retryably: clock skew must not dead-letter delivery.
    const futureIssued = new Date(Date.now() + 3600_000)
    const futureDiscovery = buildDiscoveryRecord(targetPrincipalId, nodeBId, manifestB, masterKey, {
      issued_at: futureIssued.toISOString(),
      expires_at: new Date(futureIssued.getTime() + 24 * 3600_000).toISOString(),
    })
    const thirdFollow = await signFollow(uuidv7())
    const results3 = await makeEngine({discover: () => futureDiscovery, postFrame: countingPost}).deliverBatch(10)
    expect(results3[0]!.outcome).toBe('retried')
    expect(results3[0]!.detail).toMatch(/NOT_YET_VALID/)
    expect(posts).toBe(0)
    await sql`DELETE FROM federation_outbox_envelopes WHERE event_id = ${thirdFollow.envelope.event_id}`.execute(dbA!)
    // Same policy through resolvePeer: a future directory document is
    // retried, not terminal, and nothing is POSTed.
    const futureDocument = buildDirectoryDocument(
      [buildRecord(nodeAId, manifestA), buildRecord(nodeBId, manifestB)],
      masterKey,
      {
        issued_at: futureIssued.toISOString(),
        expires_at: new Date(futureIssued.getTime() + 24 * 3600_000).toISOString(),
      },
    )
    const fourthFollow = await signFollow(uuidv7())
    const results4 = await makeEngine({document: futureDocument, postFrame: countingPost}).deliverBatch(10)
    expect(results4[0]!.outcome).toBe('retried')
    expect(results4[0]!.detail).toMatch(/NOT_YET_VALID/)
    expect(posts).toBe(0)
    await sql`DELETE FROM federation_outbox_envelopes WHERE event_id = ${fourthFollow.envelope.event_id}`.execute(dbA!)
  }, 60_000)

  it('AC7 — an envelope that keeps failing transport is dead-lettered with its original bytes', async () => {
    const aggregateId = uuidv7()
    const {envelope} = await signFollow(aggregateId)
    await stopReceiver()
    const engine = makeEngine()
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const results = await engine.deliverBatch(10)
      expect(results).toHaveLength(1)
      if (attempt < 5) expect(results[0]!.outcome).toBe('retried')
      else expect(results[0]!.outcome).toBe('dead')
    }
    const dead = await deliveryStore.listDeadLetters(dbA!)
    const letter = dead.find(row => row.event_id === envelope.event_id)
    expect(letter).toBeDefined()
    expect(letter!.reason).toBe('TRANSPORT_ERROR')
    expect(letter!.attempts).toBe(5)
    expect((letter!.original_frame as {envelope: {event_id: string}}).envelope.event_id).toBe(envelope.event_id)
    // The receiver is restored for the remaining tests.
    portB = await startReceiver().then(async port => {
      if (port !== portB) {
        manifestB = buildManifest(nodeBId, nodeBKey, `http://127.0.0.1:${port}`)
        directoryDocument = buildDirectoryDocument(
          [buildRecord(nodeAId, manifestA), buildRecord(nodeBId, manifestB)],
          masterKey,
        )
        discoveryForTarget = buildDiscoveryRecord(targetPrincipalId, nodeBId, manifestB, masterKey)
        discoveries.set(targetPrincipalId, discoveryForTarget)
      }
      return port
    })
  }, 60_000)

  it('AC3 — SSRF denied: private-range delivery is refused before any fetch', async () => {
    const post = createSafePeerPost()
    const privatePeer = {
      nodeId: nodeBId,
      apiBaseUrl: 'https://192.168.1.10:8443',
      keyDirectory: {nodeId: nodeBId, keys: [nodeBKey.descriptor]},
      capabilities: manifestB.capabilities,
      maxEnvelopeBytes: FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES,
      localProof: false,
      manifest: manifestB,
      directoryRecord: buildRecord(nodeBId, manifestB),
    }
    await expect(post(privatePeer, '{}', 'GGGGGGGGGGGGGGGGGGGGGG')).rejects.toThrow(/Blocked|disallowed/i)
    // A loopback api_base_url without local_proof fails manifest verification.
    const loopbackManifest = buildManifest(nodeBId, nodeBKey, `http://127.0.0.1:${portB}`)
    const checked = verifyManifest({...loopbackManifest, local_proof: false, tls_fingerprint: 'a'.repeat(64)}, {now: new Date()})
    expect(checked.valid).toBe(false)
    expect(checked.reason).toBe('MALFORMED')
  })

  it('AC6 — quotas before expensive work: oversized and flooding requests are refused cheaply', async () => {
    const aggregateId = uuidv7()
    const {envelope, payload} = await signFollow(aggregateId)
    // Oversized frame with a garbage signature: refused as OVERSIZED, not
    // BAD_SIGNATURE — proving no signature verification ran.
    const hugePayload = {...(payload as Record<string, unknown>), padding: 'x'.repeat(1_200_000)}
    const hugeFrame = {
      protocol_version: 'gf-fed-1.0' as const,
      envelope,
      payload: hugePayload,
      payload_digest: '0'.repeat(64),
      payload_signature: 'AAAA',
      transport_nonce: 'HHHHHHHHHHHHHHHHHHHHHH',
    }
    const oversized = await fetch(`http://127.0.0.1:${portB}/v1/federation/inbox`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(hugeFrame),
    })
    expect(oversized.status).toBe(413)
    expect(((await oversized.json()) as {reason: string}).reason).toBe('OVERSIZED')
    // Flood: 25 rapid posts exhaust the 20-burst bucket; at least one is
    // refused as QUOTA_EXCEEDED instead of being verified.
    const frame = {
      protocol_version: 'gf-fed-1.0' as const,
      envelope,
      payload,
      payload_digest: payloadDigest(payload),
      payload_signature: signPayloadBinding(
        envelope.event_id,
        payloadDigest(payload),
        nodeAKey.pair.privateKey,
        nodeAKey.descriptor,
      ),
      transport_nonce: 'IIIIIIIIIIIIIIIIIIIIII',
    }
    const statuses: number[] = []
    for (let i = 0; i < 25; i += 1) {
      const response = await fetch(`http://127.0.0.1:${portB}/v1/federation/inbox`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({...frame, transport_nonce: `J${String(i).padStart(21, '0')}`}),
      })
      statuses.push(response.status)
      await response.text()
    }
    expect(statuses).toContain(429)
  }, 60_000)

  it('AC10 — proof-only surface: no production migration was added', () => {
    const migrations = readdirSync(new URL('../migrations', import.meta.url))
    expect(migrations.filter(name => name.includes('federation'))).toEqual([])
  })
})
