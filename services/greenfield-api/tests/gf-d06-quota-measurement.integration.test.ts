import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {FederationOutboxStore} from '../src/federation/outbox-store.js'
import {FederationDeliveryStore} from '../src/federation/delivery-store.js'
import {
  generateTransportNonce,
  payloadDigest,
  signPayloadBinding,
} from '@modula/greenfield-federation-delivery'
import {mintPrincipalId, uuidv7} from '@modula/greenfield-identity'
import {
  applyFederationDdl,
  makeKey,
  percentile,
  signFollow,
  sleep,
  startDurableReceiverOnUrl,
  type DurableReceiver,
  type NodeKey,
} from './gf-d06-federation-proof-helpers.js'

/**
 * GF-D06-01 quota measurement harness (AC8, decision U9).
 *
 * Measures the D05 numbers (sender/receiver 10/s per peer, burst 20,
 * max 4 concurrent; backoff 1s/2s/4s/8s/16s; 10s ack timeout; at most
 * 5 attempts) instead of asserting them. The D05 numbers are PROPOSED;
 * this harness is the evidence that confirms or adjusts them. The
 * measured results are printed as a `GF-D06-MEASUREMENT` JSON block by
 * each test (the proof), not asserted in a comment.
 *
 * - Sustained: 3 peer nodes, 60s sustained send at 10/s per peer
 *   (GF_D06_MEASURE_SECONDS overrides the duration; the default is the
 *   U9-specified 60s), measuring accepted / refused / latency per peer.
 * - Burst: 20 envelopes in 1s, then a drain wave.
 * - Flood: 10x rate from one peer (500 sends, concurrency 10).
 * - Cheap refusal: an oversized envelope and a flooding peer are
 *   refused before signature verification (no quota token spent, and
 *   refused responses are measurably faster than accepted ones).
 *
 * The receiver is the durable-store-wired loopback receiver from the
 * D06 helpers; the sender signs real envelopes through the outbox, so
 * every counted request is a full pipeline run, not a stub.
 *
 * Skipped without MODULA_TEST_DATABASE_URL + MODULA_TEST_ADMIN_DATABASE_URL.
 * Runs in CI via the migration-validation job's D06 proof step with the
 * zero-skip guard — NOT via the plain `pnpm api:test` job, which has no
 * database.
 */

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = baseDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

const MEASURE_SECONDS = Number(process.env.GF_D06_MEASURE_SECONDS ?? 60)
const SUSTAINED_RATE_PER_SECOND = 10

type SendOutcome = {status: number; reason: string | null; latencyMs: number}

async function postFrame(port: number, frame: unknown): Promise<SendOutcome> {
  const started = performance.now()
  const response = await fetch(`http://127.0.0.1:${port}/v1/federation/inbox`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(frame),
  })
  const latencyMs = performance.now() - started
  let reason: string | null = null
  try {
    const parsed = (await response.json()) as {reason?: unknown}
    if (typeof parsed.reason === 'string') reason = parsed.reason
  } catch {
    // Non-JSON body: keep the status only.
  }
  return {status: response.status, reason, latencyMs}
}

describeIfDb.sequential('GF-D06-01 quota measurement harness (AC8)', () => {
  const dbNames: string[] = []
  let dbA: ModulaDb | undefined
  const receiverDbs: ModulaDb[] = []
  const receivers: DurableReceiver[] = []
  const outboxStore = new FederationOutboxStore()
  const deliveryStore = new FederationDeliveryStore()
  const nodeAKey = makeKey('d06-measure-node-a-key')
  const nodeAId = 'gf-node:00000000-0000-7000-8000-0000000000a1'
  const receiverKeys: NodeKey[] = [makeKey('d06-measure-node-b-key'), makeKey('d06-measure-node-c-key'), makeKey('d06-measure-node-d-key')]
  const receiverIds = [
    'gf-node:00000000-0000-7000-8000-0000000000b1',
    'gf-node:00000000-0000-7000-8000-0000000000c1',
    'gf-node:00000000-0000-7000-8000-0000000000d1',
  ]
  const actorPrincipalId = mintPrincipalId()

  async function createDbWithDdl(tag: string): Promise<{db: ModulaDb; url: string}> {
    const name = `modula_d06_m_${tag}_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`
    dbNames.push(name)
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    await admin.query(`CREATE DATABASE "${name}" OWNER modula_migrator`)
    await admin.end()
    const url = new URL(baseDatabaseUrl!)
    url.pathname = `/${name}`
    const urlString = url.toString()
    await migrateUp(urlString)
    const db = createDb(urlString)
    await applyFederationDdl(db)
    return {db, url: urlString}
  }

  async function signAndPost(
    receiver: DurableReceiver,
    aggregateId: string,
    targetPrincipalId: string,
    senderKey: NodeKey = nodeAKey,
    senderNodeId: string = nodeAId,
  ): Promise<SendOutcome> {
    const {envelope, payload} = await signFollow(dbA!, outboxStore, deliveryStore, {
      aggregateId,
      originNodeId: senderNodeId,
      originKey: senderKey,
      actorPrincipalId,
      targetPrincipalId,
    })
    const frame = {
      protocol_version: 'gf-fed-1.0' as const,
      envelope,
      payload,
      payload_digest: payloadDigest(payload),
      payload_signature: signPayloadBinding(
        envelope.event_id,
        payloadDigest(payload),
        senderKey.pair.privateKey,
        senderKey.descriptor,
      ),
      transport_nonce: generateTransportNonce(),
    }
    return postFrame(receiver.port, frame)
  }

  beforeAll(async () => {
    const a = await createDbWithDdl('a')
    dbA = a.db
    for (let i = 0; i < 3; i += 1) {
      const r = await createDbWithDdl(`r${i}`)
      receiverDbs.push(r.db)
      receivers.push(
        await startDurableReceiverOnUrl(r.db, r.url, {
          nodeId: receiverIds[i]!,
          nodeKey: receiverKeys[i]!,
          initialSender: {nodeId: nodeAId, keyDirectory: {nodeId: nodeAId, keys: [nodeAKey.descriptor]}},
        }),
      )
    }
  }, 300_000)

  afterAll(async () => {
    for (const receiver of receivers) await receiver.stop().catch(() => undefined)
    await dbA?.destroy()
    for (const db of receiverDbs) await db.destroy()
    const admin = new pg.Client({connectionString: adminDatabaseUrl!})
    await admin.connect()
    for (const name of dbNames) {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [name],
      )
      await admin.query(`DROP DATABASE "${name}"`)
    }
    await admin.end()
  })

  it(
    `sustained — 3 peers at ${SUSTAINED_RATE_PER_SECOND}/s for ${MEASURE_SECONDS}s: the proposed rate holds without refusals`,
    async () => {
      const total = SUSTAINED_RATE_PER_SECOND * MEASURE_SECONDS
      const startedAt = Date.now()
      const perPeer = await Promise.all(
        receivers.map(async (receiver, index) => {
          const aggregateId = uuidv7()
          const targetPrincipalId = mintPrincipalId()
          const outcomes: SendOutcome[] = []
          const runStart = performance.now()
          for (let i = 0; i < total; i += 1) {
            const slotAt = runStart + (i * 1000) / SUSTAINED_RATE_PER_SECOND
            const waitMs = slotAt - performance.now()
            if (waitMs > 0) await sleep(waitMs)
            outcomes.push(await signAndPost(receiver, aggregateId, targetPrincipalId))
          }
          const accepted = outcomes.filter(outcome => outcome.status === 200)
          const refused = outcomes.filter(outcome => outcome.status === 429)
          const latencies = outcomes.map(outcome => outcome.latencyMs).sort((x, y) => x - y)
          return {
            peer: receiverIds[index],
            attempted: outcomes.length,
            accepted: accepted.length,
            refused429: refused.length,
            other: outcomes.length - accepted.length - refused.length,
            latencyMs: {
              p50: percentile(latencies, 50),
              p95: percentile(latencies, 95),
              max: latencies[latencies.length - 1] ?? 0,
            },
          }
        }),
      )
      const elapsedSeconds = (Date.now() - startedAt) / 1000
      console.log(
        `GF-D06-MEASUREMENT sustained ${JSON.stringify({seconds: MEASURE_SECONDS, elapsedSeconds, ratePerSecond: SUSTAINED_RATE_PER_SECOND, perPeer})}`,
      )
      for (const peer of perPeer) {
        expect(peer.attempted).toBe(total)
        expect(peer.other).toBe(0)
        // The burst buffer (20) absorbs pacing jitter; a sustained rate
        // at the proposed limit must not refuse materially.
        expect(peer.accepted).toBeGreaterThanOrEqual(total - 10)
        expect(peer.refused429).toBeLessThanOrEqual(10)
      }
    },
    (MEASURE_SECONDS + 180) * 1000,
  )

  it('burst — 20 in 1s are accepted, the drain wave is refused cheaply', async () => {
    const receiver = receivers[0]!
    const senderKey = makeKey('d06-measure-burst-key')
    const senderNodeId = 'gf-node:00000000-0000-7000-8000-0000000000b2'
    receiver.setSender({nodeId: senderNodeId, keyDirectory: {nodeId: senderNodeId, keys: [senderKey.descriptor]}})
    const aggregateId = uuidv7()
    const targetPrincipalId = mintPrincipalId()
    const wave1: SendOutcome[] = []
    for (let i = 0; i < 20; i += 1) {
      wave1.push(await signAndPost(receiver, aggregateId, targetPrincipalId, senderKey, senderNodeId))
    }
    expect(wave1.filter(outcome => outcome.status === 200)).toHaveLength(20)
    const wave2: SendOutcome[] = []
    for (let i = 0; i < 30; i += 1) {
      wave2.push(await signAndPost(receiver, aggregateId, targetPrincipalId, senderKey, senderNodeId))
    }
    const refused = wave2.filter(outcome => outcome.status === 429)
    const accepted = wave2.filter(outcome => outcome.status === 200)
    expect(refused.length).toBeGreaterThanOrEqual(8)
    expect(refused.every(outcome => outcome.reason === 'QUOTA_EXCEEDED')).toBe(true)
    expect(accepted.length + 20).toBeLessThanOrEqual(35)
    console.log(
      `GF-D06-MEASUREMENT burst ${JSON.stringify({wave1Accepted: 20, wave2Attempted: 30, wave2Accepted: accepted.length, wave2Refused429: refused.length})}`,
    )
  }, 120_000)

  it('flood — 10x rate from one peer is refused cheaply, before verification', async () => {
    const receiver = receivers[0]!
    const senderKey = makeKey('d06-measure-flood-key')
    const senderNodeId = 'gf-node:00000000-0000-7000-8000-0000000000b3'
    receiver.setSender({nodeId: senderNodeId, keyDirectory: {nodeId: senderNodeId, keys: [senderKey.descriptor]}})
    const aggregateId = uuidv7()
    const targetPrincipalId = mintPrincipalId()
    const attempts = 500
    const concurrency = 10
    const outcomes: SendOutcome[] = []
    let next = 0
    async function worker(): Promise<void> {
      while (next < attempts) {
        next += 1
        outcomes.push(await signAndPost(receiver, aggregateId, targetPrincipalId, senderKey, senderNodeId))
      }
    }
    await Promise.all(Array.from({length: concurrency}, () => worker()))
    expect(outcomes).toHaveLength(attempts)
    const refused = outcomes.filter(outcome => outcome.status === 429)
    const accepted = outcomes.filter(outcome => outcome.status === 200)
    expect(refused.length).toBeGreaterThanOrEqual(300)
    expect(accepted.length).toBeLessThanOrEqual(150)
    expect(refused.every(outcome => outcome.reason === 'QUOTA_EXCEEDED')).toBe(true)
    // Cheap refusal: a 429 skips nonce + signature verification, so its
    // latency must be below an accepted request's.
    const refusedLatencies = refused.map(outcome => outcome.latencyMs).sort((x, y) => x - y)
    const acceptedLatencies = accepted.map(outcome => outcome.latencyMs).sort((x, y) => x - y)
    const refusedP50 = percentile(refusedLatencies, 50)
    const acceptedP50 = percentile(acceptedLatencies, 50)
    expect(refusedP50).toBeLessThan(acceptedP50)
    console.log(
      `GF-D06-MEASUREMENT flood ${JSON.stringify({attempted: attempts, accepted: accepted.length, refused429: refused.length, refusedP50Ms: refusedP50, acceptedP50Ms: acceptedP50})}`,
    )
  }, 180_000)

  it('cheap refusal — an oversized envelope spends no quota token', async () => {
    const receiver = receivers[0]!
    const senderKey = makeKey('d06-measure-oversized-key')
    const senderNodeId = 'gf-node:00000000-0000-7000-8000-0000000000b4'
    receiver.setSender({nodeId: senderNodeId, keyDirectory: {nodeId: senderNodeId, keys: [senderKey.descriptor]}})
    // No bucket row exists for this peer yet: no claim has ever run.
    expect(await receiver.durable.getState('receiver', senderNodeId)).toBeNull()
    const aggregateId = uuidv7()
    const {envelope, payload} = await signFollow(dbA!, outboxStore, deliveryStore, {
      aggregateId,
      originNodeId: senderNodeId,
      originKey: senderKey,
      actorPrincipalId,
      targetPrincipalId: mintPrincipalId(),
    })
    const hugePayload = {...(payload as Record<string, unknown>), padding: 'x'.repeat(1_200_000)}
    const oversized = await postFrame(receiver.port, {
      protocol_version: 'gf-fed-1.0' as const,
      envelope,
      payload: hugePayload,
      payload_digest: '0'.repeat(64),
      payload_signature: 'AAAA',
      transport_nonce: generateTransportNonce(),
    })
    expect(oversized.status).toBe(413)
    expect(oversized.reason).toBe('OVERSIZED')
    // Still no bucket row: the size check runs before the quota claim,
    // so the refused frame spent nothing — not even a token, and no
    // signature verification ran (garbage signature, OVERSIZED not
    // BAD_SIGNATURE).
    expect(await receiver.durable.getState('receiver', senderNodeId)).toBeNull()
    // The next normal envelope is accepted with a full burst behind it.
    const accepted = await signAndPost(receiver, uuidv7(), mintPrincipalId(), senderKey, senderNodeId)
    expect(accepted.status).toBe(200)
    const state = await receiver.durable.getState('receiver', senderNodeId)
    expect(state).not.toBeNull()
    expect(state!.tokens).toBeCloseTo(19, 6)
  }, 120_000)
})
