import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {drainOutboxOnce, purgePublishedOutboxEvents} from '../src/outbox/drain.js'

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe : describe.skip

describeLive('transactional outbox fault recovery', () => {
  let db: ModulaWorkerDb
  const suffix = randomUUID().replaceAll('-', '')
  const outboxId = `closeout-outbox-${suffix}`
  const functionName = `greenfield_closeout_outbox_fault_${suffix}`
  const triggerName = `greenfield_closeout_outbox_fault_trigger_${suffix}`

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
  })

  afterAll(async () => {
    if (!db) return
    await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON outbox_events`).execute(db).catch(() => undefined)
    await sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`).execute(db).catch(() => undefined)
    await db.deleteFrom('background_jobs').where(sql<boolean>`payload ->> 'outboxId' = ${outboxId}`).execute()
    await db.deleteFrom('outbox_events').where('id', '=', outboxId).execute()
    await db.destroy()
  })

  it('rolls back job creation when publish marking fails, then replays exactly once', async () => {
    await db.insertInto('outbox_events').values({
      id: outboxId,
      event_type: 'audit.checkpoint',
      aggregate_type: 'closeout-probe',
      aggregate_id: outboxId,
      payload: {probe: 'outbox-atomicity'},
      created_at: new Date(0),
      published_at: null,
      attempt_count: 0,
      last_error: null,
    }).execute()

    await sql.raw(`
      CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${outboxId}' AND NEW.published_at IS NOT NULL THEN
          RAISE EXCEPTION 'closeout outbox publish fault';
        END IF;
        RETURN NEW;
      END
      $$
    `).execute(db)
    await sql.raw(`
      CREATE TRIGGER ${triggerName}
      BEFORE UPDATE ON outbox_events
      FOR EACH ROW EXECUTE FUNCTION ${functionName}()
    `).execute(db)

    await expect(drainOutboxOnce(db, 1_000)).rejects.toThrow('closeout outbox publish fault')
    expect(await outboxJobs()).toHaveLength(0)
    expect((await db.selectFrom('outbox_events').select(['published_at', 'attempt_count']).where('id', '=', outboxId).executeTakeFirstOrThrow()))
      .toMatchObject({published_at: null, attempt_count: 0})

    await sql.raw(`DROP TRIGGER ${triggerName} ON outbox_events`).execute(db)
    await sql.raw(`DROP FUNCTION ${functionName}()`).execute(db)

    expect(await drainOutboxOnce(db, 1_000)).toBeGreaterThanOrEqual(1)
    expect(await outboxJobs()).toHaveLength(1)
    const published = await db.selectFrom('outbox_events').select(['published_at', 'attempt_count']).where('id', '=', outboxId).executeTakeFirstOrThrow()
    expect(published.published_at).not.toBeNull()
    expect(published.attempt_count).toBe(1)

    await drainOutboxOnce(db, 1_000)
    expect(await outboxJobs()).toHaveLength(1)
  })

  it('purges only published rows older than the retention window (M6)', async () => {
    const now = new Date()
    const old = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000)
    const recent = new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000)
    const rows = [
      {id: 'm6-old-published-' + suffix, published_at: old},
      {id: 'm6-recent-published-' + suffix, published_at: recent},
      {id: 'm6-old-unpublished-' + suffix, published_at: null},
    ]
    for (const row of rows) {
      await db.insertInto('outbox_events').values({
        id: row.id,
        event_type: 'audit.checkpoint',
        aggregate_type: 'm6-retention-probe',
        aggregate_id: row.id,
        payload: {probe: 'm6-retention'},
        created_at: row.published_at ?? old,
        published_at: row.published_at,
        attempt_count: 1,
        last_error: null,
      }).execute()
    }
    try {
      const purged = await purgePublishedOutboxEvents(db, now, 30)
      expect(purged).toBeGreaterThanOrEqual(1)
      const remaining = await db.selectFrom('outbox_events').select('id')
        .where('id', 'in', rows.map(r => r.id)).execute()
      expect(remaining.map(r => r.id).sort()).toEqual(['m6-old-unpublished-' + suffix, 'm6-recent-published-' + suffix].sort())
    } finally {
      await db.deleteFrom('outbox_events').where('id', 'in', rows.map(r => r.id)).execute()
    }
  })

  it('does not enqueue a second job when the API already stored outboxEventId', async () => {
    const eventId = `closeout-eager-${suffix}`
    const now = new Date()
    await db.insertInto('outbox_events').values({
      id: eventId,
      event_type: 'module.update',
      aggregate_type: 'module',
      aggregate_id: eventId,
      payload: {probe: 'eager-job'},
      created_at: now,
      published_at: null,
      attempt_count: 0,
      last_error: null,
    }).execute()
    await db.insertInto('background_jobs').values({
      id: `job-eager-${suffix}`,
      job_type: 'module.update',
      payload: {outboxEventId: eventId, probe: 'eager-job'},
      status: 'QUEUED',
      action: 'module.update',
      trace_id: eventId,
      priority: 100,
      available_at: now,
      lease_owner: null,
      lease_expires_at: null,
      attempt_count: 0,
      maximum_attempts: 5,
      last_error: null,
      created_at: now,
      updated_at: now,
      completed_at: null,
    }).execute()

    await drainOutboxOnce(db, 1_000)

    const jobs = await db.selectFrom('background_jobs').select('id')
      .where(sql<boolean>`coalesce(payload ->> 'outboxId', payload ->> 'outboxEventId') = ${eventId}`)
      .execute()
    expect(jobs).toHaveLength(1)
    const published = await db.selectFrom('outbox_events').select('published_at').where('id', '=', eventId).executeTakeFirstOrThrow()
    expect(published.published_at).not.toBeNull()

    await db.deleteFrom('background_jobs').where('id', '=', `job-eager-${suffix}`).execute()
    await db.deleteFrom('outbox_events').where('id', '=', eventId).execute()
  })

  async function outboxJobs() {
    return db.selectFrom('background_jobs').select('id').where(sql<boolean>`payload ->> 'outboxId' = ${outboxId}`).execute()
  }
})
