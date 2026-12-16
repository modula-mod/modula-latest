import {generateKeyPairSync} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {buildEnvelope} from '@modula/greenfield-federation'
import {
  mintNodeId,
  mintPrincipalId,
  uuidv7,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {FederationOutboxStore} from '../src/federation/outbox-store.js'

/**
 * The DB-backed applier rebuilds replay state from the applied rows on
 * every call. The next sequence must be the end of the contiguous applied
 * prefix, never max(applied) + 1: if the stored rows ever contain a gap
 * (a restored or partially written aggregate), max + 1 would refuse the
 * missing envelope as a SEQUENCE_REPLAY when it finally arrives and let
 * the aggregate carry on past the hole — exactly the skip replay.ts says
 * must never happen ("held, not skipped"). Runs on a disposable database
 * (MODULA_TEST_DATABASE_URL); skipped without one. Only the D03 proof DDL
 * is needed, so no production migration is applied here.
 */

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const NOW = new Date('2026-12-16T22:17:00.000Z')

describeIfDb.sequential('federation outbox applier with a gap in applied rows', () => {
  let db: ModulaDb
  const store = new FederationOutboxStore()
  const nodeId = mintNodeId()
  const principalId = mintPrincipalId()
  const pair = generateKeyPairSync('ed25519')
  const descriptor: GreenfieldKeyDescriptor = {
    keyId: 'outbox-gap-test-key',
    purpose: 'NODE_IDENTITY',
    algorithm: 'Ed25519',
    publicKeyDerBase64: pair.publicKey
      .export({format: 'der', type: 'spki'})
      .toString('base64'),
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: null,
    state: 'ACTIVE',
    rotatedFromKeyId: null,
    rotatedAt: null,
  }
  const directory = {nodeId, keys: [descriptor]}

  beforeAll(async () => {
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
    await db?.destroy()
  })

  function envelope(aggregateId: string, sequence: number) {
    return buildEnvelope(
      {
        eventId: uuidv7(),
        originNodeId: nodeId,
        principalId,
        aggregateId,
        sequence,
        privacyClassification: 'public',
        expiry: '2030-01-01T00:00:00.000Z',
      },
      pair.privateKey,
      descriptor,
    )
  }

  async function seedApplied(aggregateId: string, sequences: number[]) {
    for (const sequence of sequences) {
      await sql`
        INSERT INTO federation_inbox_applied (event_id, aggregate_id, sequence)
        VALUES (${uuidv7()}, ${aggregateId}, ${sequence})
      `.execute(db)
    }
  }

  it('applies the missing envelope instead of refusing it as a replay', async () => {
    const aggregateId = uuidv7()
    await seedApplied(aggregateId, [1, 3])
    const outcome = await store.apply(db, envelope(aggregateId, 2), directory, NOW)
    expect(outcome.outcome).toBe('applied')
    // With the hole filled the aggregate is contiguous again, so the
    // sequence after the previously stored rows applies in order.
    expect((await store.apply(db, envelope(aggregateId, 4), directory, NOW)).outcome).toBe(
      'applied',
    )
  })

  it('holds work past a gap at the missing sequence, never skipping it', async () => {
    const aggregateId = uuidv7()
    await seedApplied(aggregateId, [1, 3])
    const outcome = await store.apply(db, envelope(aggregateId, 4), directory, NOW)
    expect(outcome).toMatchObject({
      outcome: 'held',
      reason: 'SEQUENCE_GAP',
      expectedSequence: 2,
    })
  })

  it('keeps contiguous and empty aggregates behaving exactly as before', async () => {
    const contiguous = uuidv7()
    await seedApplied(contiguous, [1, 2])
    expect((await store.apply(db, envelope(contiguous, 3), directory, NOW)).outcome).toBe(
      'applied',
    )
    expect(await store.apply(db, envelope(contiguous, 2), directory, NOW)).toMatchObject({
      outcome: 'duplicate',
      reason: 'SEQUENCE_REPLAY',
    })
    const empty = uuidv7()
    expect(await store.apply(db, envelope(empty, 2), directory, NOW)).toMatchObject({
      outcome: 'held',
      reason: 'SEQUENCE_GAP',
      expectedSequence: 1,
    })
    expect((await store.apply(db, envelope(empty, 1), directory, NOW)).outcome).toBe('applied')
  })
})
