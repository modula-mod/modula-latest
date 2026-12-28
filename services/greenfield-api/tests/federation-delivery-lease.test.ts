import {readFileSync} from 'node:fs'
import {sql} from 'kysely'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {FEDERATION_DELIVERY_LEASE_MS, FederationDeliveryStore} from '../src/federation/delivery-store.js'
import {FederationDeliveryEngine, type PeerDirectoryInput} from '../src/federation/delivery-engine.js'

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = baseDatabaseUrl ? describe : describe.skip

/**
 * H3: federation deliveries must not wedge an aggregate forever. A claim
 * stamps a lease; reapStaleDeliveries requeues a stale claim whose worker
 * died, and dead-letters (with aggregate cascade) a stale claim that has
 * exhausted its attempts. Store-level proof on one disposable database —
 * the full two-node proof lives in gf-d05-delivery-proof.integration.
 */
describeIfDb('federation delivery lease + reaper (H3)', () => {
  const dbName = `modula_h3_${process.pid}_${Date.now()}`
  const urlFor = (name: string) => {
    const url = new URL(baseDatabaseUrl!)
    url.pathname = `/${name}`
    return url.toString()
  }
  let db: ModulaDb
  let admin: pg.Pool
  const store = new FederationDeliveryStore()
  const t0 = new Date('2026-12-08T00:00:00Z')

  async function seedEnvelope(eventId: string, aggregateId: string, sequence: number) {
    const outboxId = `h3-outbox-${eventId}`
    await sql`
      INSERT INTO outbox_events (id, event_type, aggregate_type, aggregate_id, payload, created_at)
      VALUES (${outboxId}, 'h3.probe', 'h3Aggregate', ${aggregateId}, ${JSON.stringify({probe: eventId})}::jsonb, ${t0})
    `.execute(db)
    await sql`
      INSERT INTO federation_outbox_envelopes
        (event_id, outbox_event_id, origin_node_id, principal_id, aggregate_id, sequence, digest, signature, key_id, expiry, privacy_classification)
      VALUES (${eventId}, ${outboxId}, 'node-a', 'principal-a', ${aggregateId}, ${sequence}, 'digest', 'signature', 'key-a', ${new Date(t0.getTime() + 86_400_000)}, 'internal')
    `.execute(db)
  }

  async function seed(eventId: string, aggregateId: string, sequence: number, attempts = 0) {
    await seedEnvelope(eventId, aggregateId, sequence)
    await sql`
      INSERT INTO federation_delivery_state (event_id, status, attempts, next_attempt_at, updated_at)
      VALUES (${eventId}, 'pending', ${attempts}, ${t0}, ${t0})
    `.execute(db)
  }

  const claimedIds = async (now: Date) => (await store.claimDue(db, 50, now)).map(c => c.eventId)

  // Deterministic stand-in for a racing worker: the predecessor is acked
  // after the caller claimed/selected it but before deadLetter runs.
  class AckBeforeDeadLetterStore extends FederationDeliveryStore {
    constructor(private readonly targetEventId: string) {
      super()
    }

    override async deadLetter(...args: Parameters<FederationDeliveryStore['deadLetter']>) {
      if (args[1].eventId === this.targetEventId) {
        await this.markAcked(args[0], args[1].eventId, args[5])
      }
      return super.deadLetter(...args)
    }
  }

  // Deterministic stand-in for a racing worker that dead-letters the row
  // after the engine claimed it but before markRetry runs.
  class DeadBeforeRetryStore extends FederationDeliveryStore {
    constructor(private readonly targetEventId: string) {
      super()
    }

    override async markRetry(...args: Parameters<FederationDeliveryStore['markRetry']>) {
      if (args[1] === this.targetEventId) {
        await this.markDead(args[0], args[1], 'RACING_TERMINAL', args[4])
      }
      return super.markRetry(...args)
    }
  }

  // Give a seeded envelope a payload binding and a destination principal,
  // so the engine routes it as far as discovery. With no discovery record
  // the engine takes its retryable DISCOVERY_NOT_FOUND path.
  async function bindRoutable(eventId: string) {
    await sql`
      UPDATE federation_outbox_envelopes
      SET payload_digest = 'payload-digest', payload_signature = 'payload-signature'
      WHERE event_id = ${eventId}
    `.execute(db)
    await sql`
      UPDATE outbox_events
      SET payload = ${JSON.stringify({probe: eventId, target_principal_id: 'principal-b'})}::jsonb
      WHERE id = ${`h3-outbox-${eventId}`}
    `.execute(db)
  }

  const discoveryMissEngine = (deliveryStore: FederationDeliveryStore) =>
    new FederationDeliveryEngine({
      db,
      deliveryStore,
      // Discovery misses before the directory document is ever read.
      loadPeerDirectory: () =>
        ({document: {records: []}, manifests: {}, trustRoots: []}) as unknown as PeerDirectoryInput,
      discoverHomeNode: () => null,
      postFrame: async () => {
        throw new Error('unreachable: undiscovered principal never posts')
      },
      now: () => t0,
    })

  beforeAll(async () => {
    admin = new pg.Pool({connectionString: baseDatabaseUrl})
    await admin.query(`CREATE DATABASE ${dbName}`)
    const url = urlFor(dbName)
    await migrateUp(url)
    const pool = new pg.Pool({connectionString: url})
    try {
      await pool.query(readFileSync(new URL('../../../packages/greenfield-federation/sql/001_federation_outbox_envelopes.sql', import.meta.url), 'utf8'))
      await pool.query(readFileSync(new URL('../../../packages/greenfield-federation-delivery/sql/002_federation_delivery.sql', import.meta.url), 'utf8'))
    } finally {
      await pool.end()
    }
    db = createDb(url)
  })

  afterAll(async () => {
    await db?.destroy()
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`)
    await admin.end()
  })

  it('requeues a stale claim so its aggregate can move again', async () => {
    await seed('h3-evt-1', 'h3-agg-1', 1)
    await seed('h3-evt-2', 'h3-agg-1', 2)
    const claimed = await store.claimDue(db, 10, t0)
    expect(claimed.map(c => c.eventId)).toEqual(['h3-evt-1'])
    // The worker dies: no ack, no retry. Before the lease expires the
    // reaper must leave the claim alone.
    const early = await store.reapStaleDeliveries(db, new Date(t0.getTime() + FEDERATION_DELIVERY_LEASE_MS - 1))
    expect(early).toEqual({requeued: [], deadLettered: []})
    expect((await store.getDeliveryState(db, 'h3-evt-1'))?.status).toBe('delivering')
    // After the lease expires the envelope returns to pending, attempt
    // counted, and can be claimed again — the aggregate is unwedged.
    const later = new Date(t0.getTime() + FEDERATION_DELIVERY_LEASE_MS + 1)
    const reaped = await store.reapStaleDeliveries(db, later)
    expect(reaped).toEqual({requeued: ['h3-evt-1'], deadLettered: []})
    const state = await store.getDeliveryState(db, 'h3-evt-1')
    expect(state?.status).toBe('pending')
    expect(state?.attempts).toBe(1)
    expect(state?.last_error).toBe('LEASE_EXPIRED')
    const reclaimed = await store.claimDue(db, 10, later)
    expect(reclaimed.map(c => c.eventId)).toEqual(['h3-evt-1'])
    await store.markAcked(db, 'h3-evt-1', later)
    const next = await store.claimDue(db, 10, later)
    expect(next.map(c => c.eventId)).toEqual(['h3-evt-2'])
  })

  it('dead-letters a stale claim that has exhausted its attempts, cascading the aggregate', async () => {
    await seed('h3-evt-9', 'h3-agg-2', 1, 4)
    await seed('h3-evt-10', 'h3-agg-2', 2)
    const claimed = await store.claimDue(db, 10, t0)
    expect(claimed.map(c => c.eventId)).toEqual(['h3-evt-9'])
    const later = new Date(t0.getTime() + FEDERATION_DELIVERY_LEASE_MS + 1)
    const reaped = await store.reapStaleDeliveries(db, later)
    expect(reaped.deadLettered).toEqual(['h3-evt-9'])
    expect((await store.getDeliveryState(db, 'h3-evt-9'))?.status).toBe('dead')
    // The later envelope can never apply past the gap: cascaded dead too.
    expect((await store.getDeliveryState(db, 'h3-evt-10'))?.status).toBe('dead')
    const letters = await store.listDeadLetters(db)
    expect(letters.some(l => l.event_id === 'h3-evt-9' && l.reason === 'LEASE_EXPIRED')).toBe(true)
    expect(letters.some(l => l.event_id === 'h3-evt-10' && l.reason === 'SEQUENCE_GAP_BLOCKED')).toBe(true)
  })

  it('does not claim a successor while its predecessor is delivering', async () => {
    await seed('co-del-1', 'co-agg-delivering', 1)
    await seed('co-del-2', 'co-agg-delivering', 2)
    await seed('co-del-other', 'co-agg-delivering-other', 1)
    const first = await claimedIds(t0)
    expect(first).toContain('co-del-1')
    expect(first).toContain('co-del-other')
    expect(first).not.toContain('co-del-2')
    // A second batch at the same instant must not jump the unacked predecessor.
    expect(await claimedIds(t0)).not.toContain('co-del-2')
    await store.markAcked(db, 'co-del-1', t0)
    await store.markAcked(db, 'co-del-other', t0)
    expect(await claimedIds(t0)).toContain('co-del-2')
    await store.markAcked(db, 'co-del-2', t0)
  })

  it('does not claim a successor while its predecessor is pending but not due', async () => {
    await seed('co-retry-1', 'co-agg-retry', 1)
    await seed('co-retry-2', 'co-agg-retry', 2)
    await seed('co-retry-other', 'co-agg-retry-other', 1)
    const dueAt = new Date(t0.getTime() + 16_000)
    await store.markRetry(db, 'co-retry-1', 'TRANSPORT', dueAt, t0)
    const claimed = await claimedIds(t0)
    expect(claimed).toContain('co-retry-other')
    expect(claimed).not.toContain('co-retry-2')
    await store.markAcked(db, 'co-retry-other', t0)
    expect(await claimedIds(dueAt)).toContain('co-retry-1')
    await store.markAcked(db, 'co-retry-1', dueAt)
    expect(await claimedIds(dueAt)).toContain('co-retry-2')
    await store.markAcked(db, 'co-retry-2', dueAt)
  })

  it('keeps a successor blocked behind a dead predecessor', async () => {
    await seed('co-dead-1', 'co-agg-dead', 1)
    await seed('co-dead-2', 'co-agg-dead', 2)
    await seed('co-dead-other', 'co-agg-dead-other', 1)
    await store.markDead(db, 'co-dead-1', 'TERMINAL', t0)
    const claimed = await claimedIds(t0)
    expect(claimed).toContain('co-dead-other')
    expect(claimed).not.toContain('co-dead-2')
    expect((await store.getDeliveryState(db, 'co-dead-2'))?.status).toBe('pending')
    await store.markAcked(db, 'co-dead-other', t0)
  })

  it('keeps a successor blocked behind an envelope with no delivery state', async () => {
    await seedEnvelope('co-absent-1', 'co-agg-absent', 1)
    await seed('co-absent-2', 'co-agg-absent', 2)
    await seed('co-absent-other', 'co-agg-absent-other', 1)
    const claimed = await claimedIds(t0)
    expect(claimed).toContain('co-absent-other')
    expect(claimed).not.toContain('co-absent-2')
    expect((await store.getDeliveryState(db, 'co-absent-2'))?.status).toBe('pending')
    await store.markAcked(db, 'co-absent-other', t0)
  })

  it('keeps terminal states final against late retry, dead and ack transitions', async () => {
    await seed('co-term-acked', 'co-agg-term-acked', 1)
    const claimed = await store.claimDue(db, 50, t0)
    const item = claimed.find(c => c.eventId === 'co-term-acked')
    expect(item).toBeDefined()
    await store.markAcked(db, 'co-term-acked', t0)
    // A late or racing worker must not regress an acked predecessor:
    // successors may already have been claimed past it.
    await store.markRetry(db, 'co-term-acked', 'LATE_TRANSPORT', t0, t0)
    await store.markDead(db, 'co-term-acked', 'LATE_TERMINAL', t0)
    await store.deadLetter(db, item!, 'LATE_TERMINAL', 'late dead letter', {}, t0)
    const acked = await store.getDeliveryState(db, 'co-term-acked')
    expect(acked?.status).toBe('acked')
    expect(acked?.attempts).toBe(0)
    expect((await store.listDeadLetters(db)).some(l => l.event_id === 'co-term-acked')).toBe(false)

    await seed('co-term-dead', 'co-agg-term-dead', 1)
    await store.markDead(db, 'co-term-dead', 'TERMINAL', t0)
    await store.markAcked(db, 'co-term-dead', t0)
    await store.markRetry(db, 'co-term-dead', 'LATE_TRANSPORT', t0, t0)
    const dead = await store.getDeliveryState(db, 'co-term-dead')
    expect(dead?.status).toBe('dead')
    expect(dead?.attempts).toBe(1)
    expect(dead?.last_error).toBe('TERMINAL')
  })

  it('markDead reports whether this call made the transition', async () => {
    await seed('co-markdead-pending', 'co-agg-markdead', 1)
    expect(await store.markDead(db, 'co-markdead-pending', 'TERMINAL', t0)).toBe(true)
    const dead = await store.getDeliveryState(db, 'co-markdead-pending')
    expect(dead?.status).toBe('dead')
    expect(dead?.attempts).toBe(1)
    // Guarded no-ops must not read as a transition this call made: a
    // caller cascading or reporting on the result would otherwise act
    // on a row another worker already settled, or that never existed.
    expect(await store.markDead(db, 'co-markdead-pending', 'AGAIN', t0)).toBe(false)
    expect((await store.getDeliveryState(db, 'co-markdead-pending'))?.attempts).toBe(1)
    expect((await store.getDeliveryState(db, 'co-markdead-pending'))?.last_error).toBe('TERMINAL')
    expect(await store.markDead(db, 'co-markdead-absent', 'TERMINAL', t0)).toBe(false)
    await seed('co-markdead-acked', 'co-agg-markdead-acked', 1)
    await store.markAcked(db, 'co-markdead-acked', t0)
    expect(await store.markDead(db, 'co-markdead-acked', 'LATE_TERMINAL', t0)).toBe(false)
    const acked = await store.getDeliveryState(db, 'co-markdead-acked')
    expect(acked?.status).toBe('acked')
    expect(acked?.attempts).toBe(0)
  })

  it('does not cascade or report dead when the engine predecessor was acked first', async () => {
    await seed('co-ack-engine-1', 'co-agg-ack-engine', 1)
    await seed('co-ack-engine-2', 'co-agg-ack-engine', 2)
    // The seeded envelope has no payload binding, so the engine takes its
    // terminal deadNow path; the store acks it just before deadLetter,
    // as a racing worker that received the ack would have done.
    const engine = new FederationDeliveryEngine({
      db,
      deliveryStore: new AckBeforeDeadLetterStore('co-ack-engine-1'),
      loadPeerDirectory: () => {
        throw new Error('unreachable: unbound envelope never routes')
      },
      discoverHomeNode: () => null,
      postFrame: async () => {
        throw new Error('unreachable: unbound envelope never posts')
      },
      now: () => t0,
    })
    const results = await engine.deliverBatch(50)
    expect((await store.getDeliveryState(db, 'co-ack-engine-1'))?.status).toBe('acked')
    expect((await store.getDeliveryState(db, 'co-ack-engine-2'))?.status).toBe('pending')
    expect(results.find(r => r.eventId === 'co-ack-engine-1')?.outcome).toBe('skipped')
    // The skipped detail must say what did not happen, not just carry
    // the terminal reason as if the dead-letter had been recorded.
    expect(results.find(r => r.eventId === 'co-ack-engine-1')?.detail).toBe(
      'PAYLOAD_NOT_BOUND: Envelope has no payload binding; bindPayload must run at signing time (already terminal or absent; no dead-letter or cascade)',
    )
    const letters = await store.listDeadLetters(db)
    expect(letters.some(l => l.event_id.startsWith('co-ack-engine-'))).toBe(false)
    await store.markAcked(db, 'co-ack-engine-2', t0)
  })

  it('does not cascade or report dead when the reaper predecessor was acked first', async () => {
    await seed('co-ack-reaper-1', 'co-agg-ack-reaper', 1, 4)
    await seed('co-ack-reaper-2', 'co-agg-ack-reaper', 2)
    expect(await claimedIds(t0)).toContain('co-ack-reaper-1')
    const later = new Date(t0.getTime() + FEDERATION_DELIVERY_LEASE_MS + 1)
    const reaped = await new AckBeforeDeadLetterStore('co-ack-reaper-1').reapStaleDeliveries(db, later)
    expect((await store.getDeliveryState(db, 'co-ack-reaper-1'))?.status).toBe('acked')
    expect((await store.getDeliveryState(db, 'co-ack-reaper-2'))?.status).toBe('pending')
    expect(reaped.deadLettered).not.toContain('co-ack-reaper-1')
    const letters = await store.listDeadLetters(db)
    expect(letters.some(l => l.event_id.startsWith('co-ack-reaper-'))).toBe(false)
    await store.markAcked(db, 'co-ack-reaper-2', later)
  })

  it('reports whether deadLetter transitioned, and leaves an already-dead row alone', async () => {
    await seed('co-dead-letter-1', 'co-agg-dead-letter', 1)
    const item = (await store.claimDue(db, 50, t0)).find(c => c.eventId === 'co-dead-letter-1')
    expect(item).toBeDefined()
    expect(await store.deadLetter(db, {...item!, attempts: 1}, 'TERMINAL', 'first dead letter', {}, t0)).toBe(true)
    expect(await store.deadLetter(db, {...item!, attempts: 99}, 'LATE_TERMINAL', 'late dead letter', {}, t0)).toBe(false)
    const dead = await store.getDeliveryState(db, 'co-dead-letter-1')
    expect(dead?.status).toBe('dead')
    expect(dead?.attempts).toBe(1)
    expect(dead?.last_error).toBe('first dead letter')
    const letters = (await store.listDeadLetters(db)).filter(l => l.event_id === 'co-dead-letter-1')
    expect(letters).toHaveLength(1)
    expect(letters[0]?.reason).toBe('TERMINAL')
  })

  it('does not report retried when the row was already terminal', async () => {
    await seed('co-retry-race-1', 'co-agg-retry-race', 1)
    await seed('co-retry-race-2', 'co-agg-retry-race', 2)
    await bindRoutable('co-retry-race-1')
    // Discovery misses, so the engine tries to schedule a retry; the
    // store dead-letters the row just before markRetry, as a racing
    // worker would have done. The guarded update is a no-op, and the
    // engine must not claim a retry was scheduled.
    const results = await discoveryMissEngine(new DeadBeforeRetryStore('co-retry-race-1')).deliverBatch(50)
    expect(results.find(r => r.eventId === 'co-retry-race-1')?.outcome).toBe('skipped')
    expect(results.find(r => r.eventId === 'co-retry-race-1')?.detail).toBe(
      'DISCOVERY_NOT_FOUND: No discovery record for principal principal-b (already terminal or absent; no retry scheduled)',
    )
    const dead = await store.getDeliveryState(db, 'co-retry-race-1')
    expect(dead?.status).toBe('dead')
    expect(dead?.attempts).toBe(1)
    expect(dead?.last_error).toBe('RACING_TERMINAL')
    expect((await store.getDeliveryState(db, 'co-retry-race-2'))?.status).toBe('pending')
  })

  it('does not cascade or report dead when an attempts-exhausted predecessor was acked first', async () => {
    await seed('co-exhausted-ack-1', 'co-agg-exhausted-ack', 1, 4)
    await seed('co-exhausted-ack-2', 'co-agg-exhausted-ack', 2)
    await bindRoutable('co-exhausted-ack-1')
    // The retryable discovery miss is the fifth attempt, so retryOrDead
    // takes its attempts-exhausted dead-letter branch; the store acks
    // the row just before deadLetter.
    const results = await discoveryMissEngine(new AckBeforeDeadLetterStore('co-exhausted-ack-1')).deliverBatch(50)
    expect(results.find(r => r.eventId === 'co-exhausted-ack-1')?.outcome).toBe('skipped')
    // Same discovery miss as the retry race, but attempts-exhausted:
    // the qualification is the dead-letter one, never a retry claim.
    expect(results.find(r => r.eventId === 'co-exhausted-ack-1')?.detail).toBe(
      'DISCOVERY_NOT_FOUND: No discovery record for principal principal-b (already terminal or absent; no dead-letter or cascade)',
    )
    expect((await store.getDeliveryState(db, 'co-exhausted-ack-1'))?.status).toBe('acked')
    expect((await store.getDeliveryState(db, 'co-exhausted-ack-2'))?.status).toBe('pending')
    const letters = await store.listDeadLetters(db)
    expect(letters.some(l => l.event_id.startsWith('co-exhausted-ack-'))).toBe(false)
    await store.markAcked(db, 'co-exhausted-ack-2', t0)
  })

  it('does not report a successor acked during the cascade as cascaded', async () => {
    await seed('co-cascade-ack-1', 'co-agg-cascade-ack', 1)
    await seed('co-cascade-ack-2', 'co-agg-cascade-ack', 2)
    await seed('co-cascade-ack-3', 'co-agg-cascade-ack', 3)
    const item = (await store.claimDue(db, 50, t0)).find(c => c.eventId === 'co-cascade-ack-1')
    expect(item).toBeDefined()
    expect(await store.deadLetter(db, {...item!, attempts: 1}, 'TERMINAL', 'predecessor dead', {}, t0)).toBe(true)
    // The second envelope is acked between the cascade select and its
    // deadLetter; only the third actually transitions.
    const cascaded = await new AckBeforeDeadLetterStore('co-cascade-ack-2').cascadeDeadLetterSameAggregate(
      db,
      'co-agg-cascade-ack',
      1,
      'Predecessor dead-lettered; later envelopes can never apply past the gap',
      t0,
    )
    expect(cascaded).toEqual(['co-cascade-ack-3'])
    expect((await store.getDeliveryState(db, 'co-cascade-ack-2'))?.status).toBe('acked')
    expect((await store.getDeliveryState(db, 'co-cascade-ack-3'))?.status).toBe('dead')
    expect((await store.listDeadLetters(db)).some(l => l.event_id === 'co-cascade-ack-2')).toBe(false)
  })

  it('reports whether ack, retry and dead-letter transitioned, including an absent row', async () => {
    await seed('co-report-1', 'co-agg-report', 1)
    const item = (await store.claimDue(db, 50, t0)).find(c => c.eventId === 'co-report-1')
    expect(item).toBeDefined()
    expect(await store.markRetry(db, 'co-report-1', 'TRANSPORT', t0, t0)).toBe(true)
    expect(await store.markAcked(db, 'co-report-1', t0)).toBe(true)
    // Guarded-out calls on the terminal row report no transition.
    expect(await store.markAcked(db, 'co-report-1', t0)).toBe(false)
    expect(await store.markRetry(db, 'co-report-1', 'LATE_TRANSPORT', t0, t0)).toBe(false)
    const acked = await store.getDeliveryState(db, 'co-report-1')
    expect(acked?.status).toBe('acked')
    expect(acked?.attempts).toBe(1)

    expect(await store.markAcked(db, 'co-report-absent', t0)).toBe(false)
    expect(await store.markRetry(db, 'co-report-absent', 'TRANSPORT', t0, t0)).toBe(false)
    expect(
      await store.deadLetter(db, {...item!, eventId: 'co-report-absent', attempts: 1}, 'TERMINAL', 'absent row', {}, t0),
    ).toBe(false)
    expect(await store.getDeliveryState(db, 'co-report-absent')).toBeNull()
    expect((await store.listDeadLetters(db)).some(l => l.event_id === 'co-report-absent')).toBe(false)
  })
})
