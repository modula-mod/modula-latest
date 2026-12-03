import {generateKeyPairSync, randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {sql, type Transaction} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import type {Database} from '../src/database/types.js'
import {FederationOutboxError, FederationOutboxStore} from '../src/federation/outbox-store.js'
import {buildEnvelope, envelopeDigest, verifyEnvelope} from '@modula/greenfield-federation'
import {
  mintNodeId,
  mintPrincipalId,
  uuidv7,
  type GreenfieldKeyDescriptor,
  type GreenfieldKeyDirectory,
} from '@modula/greenfield-identity'

/**
 * GF-D03-01 proof, database-backed. Runs on a disposable database
 * (MODULA_TEST_DATABASE_URL); skipped without one. The proof DDL
 * (packages/greenfield-federation/sql/001_federation_outbox_envelopes.sql)
 * is applied here — it is NOT a production migration (M2 owns that).
 *
 * The proof uses only the D01 envelope and the D02 key directory: a second
 * node would verify these envelopes with exactly the same inputs.
 */

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb.sequential('GF-D03-01 signed federation outbox proof', () => {
  let db: ModulaDb | undefined
  const store = new FederationOutboxStore()
  const nodeId = mintNodeId()
  const principalId = mintPrincipalId()
  const nodePair = generateKeyPairSync('ed25519')
  const nodeKeyId = 'd03-proof-node-key'
  const nodeDescriptor: GreenfieldKeyDescriptor = {
    keyId: nodeKeyId,
    purpose: 'NODE_IDENTITY',
    algorithm: 'Ed25519',
    publicKeyDerBase64: nodePair.publicKey.export({format: 'der', type: 'spki'}).toString('base64'),
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: null,
    state: 'ACTIVE',
    rotatedFromKeyId: null,
    rotatedAt: null,
  }
  const directory: GreenfieldKeyDirectory = {nodeId, keys: [nodeDescriptor]}

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    const ddl = readFileSync(
      new URL(
        '../../../packages/greenfield-federation/sql/001_federation_outbox_envelopes.sql',
        import.meta.url,
      ),
      'utf8',
    )
    await sql.raw(ddl).execute(db)
  })

  afterAll(async () => {
    if (!db) return
    await sql`DROP TABLE IF EXISTS federation_inbox_applied`.execute(db).catch(() => undefined)
    await sql`DROP TABLE IF EXISTS federation_outbox_envelopes`.execute(db).catch(() => undefined)
    await sql`DROP TABLE IF EXISTS federation_outbox_sequences`.execute(db).catch(() => undefined)
    await db.destroy()
  })

  async function insertOutboxRow(
    trx: Transaction<Database>,
    aggregateId: string,
    eventType = 'notification.follow',
  ): Promise<string> {
    const id = `outbox-${randomUUID()}`
    await trx
      .insertInto('outbox_events')
      .values({
        id,
        event_type: eventType,
        aggregate_type: 'test-aggregate',
        aggregate_id: aggregateId,
        payload: {},
        created_at: new Date(),
        published_at: null,
        attempt_count: 0,
        last_error: null,
      })
      .execute()
    return id
  }

  async function signInTransaction(aggregateId: string, eventType = 'notification.follow') {
    return db!.transaction().execute(async trx => {
      const outboxEventId = await insertOutboxRow(trx, aggregateId, eventType)
      return store.signAndStore(trx, {
        outboxEventId,
        eventType,
        aggregateId,
        principalId,
        originNodeId: nodeId,
        privacyClassification: 'public',
        privateKey: nodePair.privateKey,
        keyDescriptor: nodeDescriptor,
      })
    })
  }

  it('AC1 commits the envelope with its outbox row, and a rollback leaves neither', async () => {
    const aggregateId = uuidv7()
    const envelope = await signInTransaction(aggregateId)
    expect(envelope.sequence_or_clock).toBe(1)
    const stored = await sql<{event_id: string; outbox_event_id: string; digest: string; signature: string; sequence: number}>`
      SELECT event_id, outbox_event_id, digest, signature, sequence
      FROM federation_outbox_envelopes WHERE event_id = ${envelope.event_id}
    `.execute(db!)
    expect(stored.rows).toHaveLength(1)
    expect(stored.rows[0].digest).toBe(envelope.digest)
    expect(stored.rows[0].signature).toBe(envelope.signature)
    expect(stored.rows[0].sequence).toBe(1)

    const rollbackAggregateId = uuidv7()
    await expect(
      db!.transaction().execute(async trx => {
        const outboxEventId = await insertOutboxRow(trx, rollbackAggregateId)
        await store.signAndStore(trx, {
          outboxEventId,
          eventType: 'notification.follow',
          aggregateId: rollbackAggregateId,
          principalId,
          originNodeId: nodeId,
          privacyClassification: 'public',
          privateKey: nodePair.privateKey,
          keyDescriptor: nodeDescriptor,
        })
        throw new Error('boom — prove the rollback')
      }),
    ).rejects.toThrow('boom — prove the rollback')
    const envelopes = await sql<{event_id: string}>`
      SELECT event_id FROM federation_outbox_envelopes WHERE aggregate_id = ${rollbackAggregateId}
    `.execute(db!)
    expect(envelopes.rows).toHaveLength(0)
    const outboxRows = await sql<{id: string}>`
      SELECT id FROM outbox_events WHERE aggregate_id = ${rollbackAggregateId}
    `.execute(db!)
    expect(outboxRows.rows).toHaveLength(0)
    const sequences = await sql<{aggregate_id: string}>`
      SELECT aggregate_id FROM federation_outbox_sequences WHERE aggregate_id = ${rollbackAggregateId}
    `.execute(db!)
    expect(sequences.rows).toHaveLength(0)
  })

  it('AC2 the stored envelope recomputes exactly per D01', async () => {
    const aggregateId = uuidv7()
    const envelope = await signInTransaction(aggregateId)
    const verification = verifyEnvelope(envelope, directory)
    expect(verification.valid).toBe(true)
    const {digest: _digest, signature: _signature, ...unsigned} = envelope
    expect(envelope.digest).toBe(envelopeDigest(unsigned))
    const tampered = {...envelope, sequence_or_clock: envelope.sequence_or_clock + 1}
    const tamperedResult = verifyEnvelope(tampered, directory)
    expect(tamperedResult.valid).toBe(false)
    expect(tamperedResult.reason).toBe('DIGEST_MISMATCH')
  })

  it('AC3 sequences are gapless per aggregate, including under concurrency', async () => {
    const aggregateId = uuidv7()
    const sequences: number[] = []
    for (let index = 0; index < 3; index++) {
      sequences.push((await signInTransaction(aggregateId)).sequence_or_clock)
    }
    expect(sequences).toEqual([1, 2, 3])

    const concurrentAggregateId = uuidv7()
    const results = await Promise.all(
      Array.from({length: 10}, () => signInTransaction(concurrentAggregateId)),
    )
    expect(results.map(result => result.sequence_or_clock).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ])
  })

  it('AC4 applying twice applies once; gaps pause; filling the gap applies held envelopes', async () => {
    const aggregateId = uuidv7()
    const envelopeFor = (sequence: number) =>
      buildEnvelope(
        {
          eventId: uuidv7(),
          originNodeId: nodeId,
          principalId,
          aggregateId,
          sequence,
          privacyClassification: 'public',
          expiry: '2030-01-01T00:00:00.000Z',
        },
        nodePair.privateKey,
        nodeDescriptor,
      )
    const first = envelopeFor(1)
    const second = envelopeFor(2)
    const third = envelopeFor(3)
    const fourth = envelopeFor(4)
    const fifth = envelopeFor(5)
    expect((await store.apply(db!, first, directory)).outcome).toBe('applied')
    expect((await store.apply(db!, second, directory)).outcome).toBe('applied')
    expect((await store.apply(db!, third, directory)).outcome).toBe('applied')
    const replay = await store.apply(db!, second, directory)
    expect(replay.outcome).toBe('duplicate')
    expect(replay.reason).toBe('EVENT_REPLAY')
    const held = await store.apply(db!, fifth, directory)
    expect(held.outcome).toBe('held')
    expect(held.reason).toBe('SEQUENCE_GAP')
    expect((await store.apply(db!, fourth, directory)).outcome).toBe('applied')
    expect((await store.apply(db!, fifth, directory)).outcome).toBe('applied')
    const sequenceReplay = await store.apply(db!, envelopeFor(2), directory)
    expect(sequenceReplay.outcome).toBe('duplicate')
    expect(sequenceReplay.reason).toBe('SEQUENCE_REPLAY')
    const applied = await sql<{applied_count: number}>`
      SELECT COUNT(*)::int AS applied_count FROM federation_inbox_applied WHERE aggregate_id = ${aggregateId}
    `.execute(db!)
    expect(applied.rows[0].applied_count).toBe(5)
    const tampered = {...envelopeFor(6), sequence_or_clock: 7}
    const rejected = await store.apply(db!, tampered, directory)
    expect(rejected.outcome).toBe('rejected')
    expect(rejected.reason).toBe('DIGEST_MISMATCH')
  })

  it('AC6 envelopes signed with the new key verify under a rotated directory; old envelopes still verify in grace', async () => {
    const newPair = generateKeyPairSync('ed25519')
    const newDescriptor: GreenfieldKeyDescriptor = {
      keyId: 'd03-proof-node-key-new',
      purpose: 'NODE_IDENTITY',
      algorithm: 'Ed25519',
      publicKeyDerBase64: newPair.publicKey.export({format: 'der', type: 'spki'}).toString('base64'),
      validFrom: '2026-01-01T00:00:00.000Z',
      validUntil: null,
      state: 'ACTIVE',
      rotatedFromKeyId: null,
      rotatedAt: null,
    }
    const rotatedDescriptor: GreenfieldKeyDescriptor = {
      ...nodeDescriptor,
      state: 'ROTATED',
      rotatedAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    }
    const rotatedDirectory: GreenfieldKeyDirectory = {
      nodeId,
      keys: [rotatedDescriptor, newDescriptor],
    }
    const oldEnvelope = buildEnvelope(
      {
        eventId: uuidv7(),
        originNodeId: nodeId,
        principalId,
        aggregateId: uuidv7(),
        sequence: 1,
        privacyClassification: 'public',
        expiry: '2030-01-01T00:00:00.000Z',
      },
      nodePair.privateKey,
      nodeDescriptor,
    )
    expect(verifyEnvelope(oldEnvelope, rotatedDirectory).valid).toBe(true)
    const aggregateId = uuidv7()
    const newEnvelope = await db!.transaction().execute(async trx => {
      const outboxEventId = await insertOutboxRow(trx, aggregateId)
      return store.signAndStore(trx, {
        outboxEventId,
        eventType: 'notification.follow',
        aggregateId,
        principalId,
        originNodeId: nodeId,
        privacyClassification: 'public',
        privateKey: newPair.privateKey,
        keyDescriptor: newDescriptor,
      })
    })
    expect(verifyEnvelope(newEnvelope, rotatedDirectory).valid).toBe(true)
    const revokedDirectory: GreenfieldKeyDirectory = {
      nodeId,
      keys: [{...nodeDescriptor, state: 'REVOKED'}],
    }
    const revoked = verifyEnvelope(oldEnvelope, revokedDirectory)
    expect(revoked.valid).toBe(false)
    expect(revoked.reason).toBe('KEY_REVOKED')
  })

  it('AC7 ineligible types and private privacy are refused at signing', async () => {
    const aggregateId = uuidv7()
    let caught: unknown
    try {
      await db!.transaction().execute(async trx => {
        const outboxEventId = await insertOutboxRow(trx, aggregateId, 'search.index.post')
        await store.signAndStore(trx, {
          outboxEventId,
          eventType: 'search.index.post',
          aggregateId,
          principalId,
          originNodeId: nodeId,
          privacyClassification: 'public',
          privateKey: nodePair.privateKey,
          keyDescriptor: nodeDescriptor,
        })
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(FederationOutboxError)
    expect((caught as FederationOutboxError).reason).toBe('NOT_ELIGIBLE')
    const envelopes = await sql<{event_id: string}>`
      SELECT event_id FROM federation_outbox_envelopes WHERE aggregate_id = ${aggregateId}
    `.execute(db!)
    expect(envelopes.rows).toHaveLength(0)

    const privateAggregateId = uuidv7()
    let privateCaught: unknown
    try {
      await db!.transaction().execute(async trx => {
        const outboxEventId = await insertOutboxRow(trx, privateAggregateId)
        await store.signAndStore(trx, {
          outboxEventId,
          eventType: 'notification.follow',
          aggregateId: privateAggregateId,
          principalId,
          originNodeId: nodeId,
          privacyClassification: 'private',
          privateKey: nodePair.privateKey,
          keyDescriptor: nodeDescriptor,
        })
      })
    } catch (error) {
      privateCaught = error
    }
    expect(privateCaught).toBeInstanceOf(FederationOutboxError)
    expect((privateCaught as FederationOutboxError).reason).toBe('BAD_PRIVACY')
  })
})
