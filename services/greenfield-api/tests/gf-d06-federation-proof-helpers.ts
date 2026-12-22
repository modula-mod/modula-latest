import {createHash, generateKeyPairSync} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {createServer as createHttpServer, type Server} from 'node:http'
import {sql} from 'kysely'
import pg from 'pg'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {FederationOutboxStore} from '../src/federation/outbox-store.js'
import {FederationInboxStore} from '../src/federation/inbox-store.js'
import {FederationDeliveryStore} from '../src/federation/delivery-store.js'
import {
  FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES,
  DurableQuotaStore,
  TokenBucket,
  buildAck,
  manifestDigest,
  payloadDigest,
  signPayloadBinding,
  type DirectoryDocument,
  type DirectoryRecord,
  type DiscoveryRecord,
  type MasterTrustRoot,
  type NodeManifest,
} from '@modula/greenfield-federation-delivery'
import {buildEnvelope} from '@modula/greenfield-federation'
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
 * Shared fixtures for the GF-D06-01 proof tests (Child B: quotas,
 * verification choke point, Master-outage, pull re-check).
 *
 * The node/directory/discovery builders mirror the D05 proof test
 * (services/greenfield-api/tests/gf-d05-delivery-proof.integration.test.ts),
 * which owns the canonical two-node fixtures; this file reuses the same
 * shapes so D06 results are comparable with D05's. New here:
 * `signAuthorityEvent` (an authority-changing envelope — cutover /
 * delegation acceptance / fencing — built with the type-agnostic
 * `buildEnvelope`, because the D03 allowlist carries only
 * `notification.follow` and `signAndStore` rightly refuses anything
 * else), and `startDurableReceiver` (the receiver path with the durable
 * quota store wired at the HTTP handler seam — see below).
 *
 * Receiver seam note: `FederationInboxStore` takes a synchronous
 * `quotaBucket` factory, so the async durable store cannot plug into
 * that option directly. The D06 proof wires the durable store at the
 * HTTP handler seam — size check, then the durable claim (fail closed),
 * then `inboxStore.receive` with an unbounded in-process bucket — and
 * M2 must add an async quota hook inside the inbox store to move this
 * seam into production code. The behaviour proved here (atomic claim,
 * cheap refusal, restart survival) is the store's, and it is the same
 * store either seam calls.
 */

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function makeKey(
  keyId: string,
  purpose: 'NODE_IDENTITY' | 'IDENTITY_DELEGATION' = 'NODE_IDENTITY',
  state: 'ACTIVE' | 'ROTATED' | 'REVOKED' = 'ACTIVE',
) {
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

export type NodeKey = ReturnType<typeof makeKey>

export function buildManifest(nodeId: string, key: NodeKey, apiBaseUrl: string): NodeManifest {
  const issuedAt = new Date(Date.now() - 3600_000)
  const expiresAt = new Date(issuedAt.getTime() + 7 * 24 * 3600_000 - 3600_000)
  const payload = {
    protocol_version: 'greenfield-node-manifest/1.0' as const,
    node_id: nodeId,
    short_name: `proof-${nodeId.slice(-4)}`,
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

export function buildRecord(
  nodeId: string,
  manifest: NodeManifest,
  overrides: Partial<DirectoryRecord> = {},
): DirectoryRecord {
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

export function buildDirectoryDocument(
  records: DirectoryRecord[],
  master: NodeKey,
): DirectoryDocument {
  const now = new Date()
  const payload = {
    protocol_version: 'greenfield-directory-document/1.0' as const,
    records,
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 24 * 3600_000).toISOString(),
    signer_key_id: master.descriptor.keyId,
  }
  const digest = sha256Hex(canonicalJsonStringify(payload))
  const signature = ed25519Sign(master.pair.privateKey, canonicalSignableBytes(payload))
  return {...payload, digest, signature}
}

export function buildDiscoveryRecord(
  principalId: string,
  homeNodeId: string,
  manifest: NodeManifest,
  master: NodeKey,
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

export function newNodeIds() {
  return {nodeId: mintNodeId(), principalId: mintPrincipalId()}
}

export async function createProofDatabase(
  adminDatabaseUrl: string,
  baseDatabaseUrl: string,
  tag: string,
): Promise<{db: ModulaDb; name: string; url: string}> {
  const name = `modula_d06_${tag}_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`
  const admin = new pg.Client({connectionString: adminDatabaseUrl})
  await admin.connect()
  try {
    await admin.query(`CREATE DATABASE "${name}" OWNER modula_migrator`)
  } finally {
    await admin.end()
  }
  const url = new URL(baseDatabaseUrl)
  url.pathname = `/${name}`
  const urlString = url.toString()
  await migrateUp(urlString)
  const db = createDb(urlString)
  return {db, name, url: urlString}
}

export async function dropProofDatabase(
  adminDatabaseUrl: string,
  db: ModulaDb,
  name: string,
): Promise<void> {
  await db.destroy()
  const admin = new pg.Client({connectionString: adminDatabaseUrl})
  await admin.connect()
  try {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [name],
    )
    await admin.query(`DROP DATABASE "${name}"`)
  } finally {
    await admin.end()
  }
}

/** Apply the federation proof DDL (001 outbox, 002 delivery, 003 D06 quota + audit). */
export async function applyFederationDdl(db: ModulaDb): Promise<void> {
  const ddl1 = readFileSync(
    new URL('../../../packages/greenfield-federation/sql/001_federation_outbox_envelopes.sql', import.meta.url),
    'utf8',
  )
  const ddl2 = readFileSync(
    new URL('../../../packages/greenfield-federation-delivery/sql/002_federation_delivery.sql', import.meta.url),
    'utf8',
  )
  const ddl3 = readFileSync(
    new URL('../../../packages/greenfield-federation-delivery/sql/003_federation_quota_store.sql', import.meta.url),
    'utf8',
  )
  await sql.raw(ddl1).execute(db)
  await sql.raw(ddl2).execute(db)
  await sql.raw(ddl3).execute(db)
}

/**
 * Sign a `notification.follow` event through the outbox (the D05 path:
 * eligibility-checked `signAndStore` + payload binding).
 */
export async function signFollow(
  db: ModulaDb,
  outboxStore: FederationOutboxStore,
  deliveryStore: FederationDeliveryStore,
  input: {
    aggregateId: string
    originNodeId: string
    originKey: NodeKey
    actorPrincipalId: string
    targetPrincipalId: string
  },
) {
  const payload = {
    type: 'notification.follow',
    actor_principal_id: input.actorPrincipalId,
    target_principal_id: input.targetPrincipalId,
    followed_at: new Date().toISOString(),
  }
  return db.transaction().execute(async trx => {
    const outboxEventId = `outbox-${uuidv7()}`
    await trx
      .insertInto('outbox_events')
      .values({
        id: outboxEventId,
        event_type: 'notification.follow',
        aggregate_type: 'test-aggregate',
        aggregate_id: input.aggregateId,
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
      aggregateId: input.aggregateId,
      principalId: input.actorPrincipalId,
      originNodeId: input.originNodeId,
      privacyClassification: 'public',
      privateKey: input.originKey.pair.privateKey,
      keyDescriptor: input.originKey.descriptor,
    })
    await deliveryStore.bindPayload(trx, envelope.event_id, payload, input.originKey.pair.privateKey, input.originKey.descriptor)
    return {envelope, payload}
  })
}

/**
 * Sign an authority-changing event (cutover / delegation acceptance /
 * fencing). The envelope mechanism is type-agnostic, so the envelope is
 * built directly with `buildEnvelope` and the rows are inserted by hand
 * (sequence allocation mirrors `FederationOutboxStore.allocateSequence`);
 * `signAndStore` is deliberately not used — it enforces the D03
 * allowlist, which carries only `notification.follow` in v1. The
 * payload binding is the same `bindPayload` the engine requires.
 */
export async function signAuthorityEvent(
  db: ModulaDb,
  deliveryStore: FederationDeliveryStore,
  input: {
    aggregateId: string
    originNodeId: string
    originKey: NodeKey
    actorPrincipalId: string
    targetPrincipalId: string
    eventType: 'authority.cutover' | 'identity.delegation.accepted' | 'authority.fencing'
    extra?: Record<string, unknown>
  },
) {
  const payload = {
    type: input.eventType,
    actor_principal_id: input.actorPrincipalId,
    target_principal_id: input.targetPrincipalId,
    authority_epoch: 2,
    migration_id: uuidv7(),
    ...(input.extra ?? {}),
  }
  return db.transaction().execute(async trx => {
    const outboxEventId = `outbox-${uuidv7()}`
    await trx
      .insertInto('outbox_events')
      .values({
        id: outboxEventId,
        event_type: input.eventType,
        aggregate_type: 'test-aggregate',
        aggregate_id: input.aggregateId,
        payload,
        created_at: new Date(),
        published_at: null,
        attempt_count: 0,
        last_error: null,
      })
      .execute()
    const sequenceRow = await sql<{sequence: number}>`
      INSERT INTO federation_outbox_sequences (aggregate_id, next_sequence)
      VALUES (${input.aggregateId}, 2)
      ON CONFLICT (aggregate_id) DO UPDATE
        SET next_sequence = federation_outbox_sequences.next_sequence + 1
      RETURNING next_sequence - 1 AS sequence
    `.execute(trx)
    const sequence = sequenceRow.rows[0]?.sequence
    if (!sequence) throw new Error(`Failed to allocate a federation sequence for aggregate ${input.aggregateId}`)
    const envelope = buildEnvelope(
      {
        eventId: uuidv7(),
        originNodeId: input.originNodeId,
        principalId: input.actorPrincipalId,
        aggregateId: input.aggregateId,
        sequence,
        privacyClassification: 'public',
      },
      input.originKey.pair.privateKey,
      input.originKey.descriptor,
    )
    await sql`
      INSERT INTO federation_outbox_envelopes
        (event_id, outbox_event_id, origin_node_id, principal_id, aggregate_id, sequence, digest, signature, key_id, expiry, privacy_classification)
      VALUES (${envelope.event_id}, ${outboxEventId}, ${envelope.origin_node_id}, ${envelope.principal_id},
        ${envelope.aggregate_id}, ${envelope.sequence_or_clock}, ${envelope.digest}, ${envelope.signature},
        ${input.originKey.descriptor.keyId}, ${envelope.expiry}, ${envelope.privacy_classification})
    `.execute(trx)
    await deliveryStore.bindPayload(trx, envelope.event_id, payload, input.originKey.pair.privateKey, input.originKey.descriptor)
    return {envelope, payload}
  })
}

export type DurableReceiverSender = {
  nodeId: string
  keyDirectory: {nodeId: string; keys: GreenfieldKeyDescriptor[]}
}

export type DurableReceiver = {
  port: number
  inboxStore: FederationInboxStore
  durable: DurableQuotaStore
  pool: pg.Pool
  /** Switch the sender peer the receiver expects (tests run sequentially, so this is safe). */
  setSender: (sender: DurableReceiverSender) => void
  stop: () => Promise<void>
}

/**
 * A loopback federation receiver with the durable quota store wired in
 * front of it (the D06 proof seam): frame size, then the durable claim
 * (fail closed: 429 QUOTA_EXCEEDED when the budget is spent, 503
 * QUOTA_STORE_UNAVAILABLE when the store is down), then the inbox
 * pipeline. The inbox store's own in-process bucket is unbounded here
 * so the measured behaviour is the durable store's alone.
 */
export async function startDurableReceiverOnUrl(
  db: ModulaDb,
  dbUrl: string,
  input: {
    nodeId: string
    nodeKey: NodeKey
    initialSender: DurableReceiverSender
    maxEnvelopeBytes?: number
  },
): Promise<DurableReceiver> {
  const pool = new pg.Pool({connectionString: dbUrl, max: 10})
  const durable = new DurableQuotaStore(async (text, parameters) => {
    const result = await pool.query(text, parameters as unknown[])
    return {rows: result.rows as Array<Record<string, unknown>>}
  })
  const inboxStore = new FederationInboxStore(db, new FederationOutboxStore(), {
    maxEnvelopeBytes: input.maxEnvelopeBytes ?? FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES,
    ackSigner: ({eventId, transportNonce, receivedAt}) =>
      buildAck(
        {eventId, receiverNodeId: input.nodeId, transportNonce, receivedAt: receivedAt.toISOString()},
        input.nodeKey.pair.privateKey,
        input.nodeKey.descriptor,
      ),
    // Unbounded in-process bucket: the durable store is the only gate.
    quotaBucket: () => new TokenBucket(1_000_000_000, 1_000_000_000),
  })
  let sender = input.initialSender
  const maxEnvelopeBytes = input.maxEnvelopeBytes ?? FEDERATION_DEFAULT_MAX_ENVELOPE_BYTES
  const server: Server = createHttpServer(async (req, res) => {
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
        // 1. Frame size — before any parsing, verification, or quota spend.
        if (rawBody.length > maxEnvelopeBytes) {
          res.writeHead(413, {'content-type': 'application/json'})
          res.end(JSON.stringify({reason: 'OVERSIZED', detail: `Frame is ${rawBody.length} bytes; the advertised maximum is ${maxEnvelopeBytes}`}))
          return
        }
        // 2. Durable per-peer quota — before any expensive work. Fail closed.
        let claim
        try {
          claim = await durable.tryConsume('receiver', sender.nodeId, new Date())
        } catch {
          res.writeHead(503, {'content-type': 'application/json'})
          res.end(JSON.stringify({reason: 'QUOTA_STORE_UNAVAILABLE', detail: 'Durable quota store is down; delivery refused (fail closed)'}))
          return
        }
        if (!claim.allowed) {
          res.writeHead(429, {'content-type': 'application/json'})
          res.end(JSON.stringify({reason: 'QUOTA_EXCEEDED', detail: `Per-peer delivery quota exceeded for ${sender.nodeId}`}))
          return
        }
        const result = await inboxStore.receive({
          rawBody,
          peerNodeId: sender.nodeId,
          keyDirectory: sender.keyDirectory,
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
  return {
    port: address.port,
    inboxStore,
    durable,
    pool,
    setSender: next => {
      sender = next
    },
    stop: async () => {
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await pool.end()
    },
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Median / percentile helpers for the measurement harness. */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]!
}
