import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaWorkerDb} from '../database.js'

/**
 * Classic transactional-outbox drain: converts unpublished `outbox_events`
 * rows into `background_jobs`. Idempotent by design — if a `background_jobs`
 * row already exists for a given outbox event (e.g. because the API's write
 * path also eagerly enqueues a job in the same DB transaction as a fast
 * path), this is a no-op reconciliation pass rather than a duplicate
 * enqueue. That makes it safe to run this drain loop unconditionally as a
 * backstop: any outbox row that *didn't* get an eager job (crash between the
 * two inserts, a future writer that only writes the outbox, etc.) still
 * reliably gets one.
 *
 * The whole batch runs inside a single transaction so `FOR UPDATE SKIP
 * LOCKED` actually holds its locks for the duration of the claim + convert
 * + mark-published sequence (Postgres releases row locks from a bare
 * top-level `SELECT ... FOR UPDATE` as soon as that statement finishes).
 */
/**
 * M6 retention: published outbox rows are kept for 30 days (audit /
 * debugging window) and then purged, in bounded batches, so the table the
 * drain scans every pass stops growing monotonically. Unpublished rows are
 * never touched — they are the drain's work queue. The period is operator
 * configurable via MODULA_WORKER_OUTBOX_RETENTION_DAYS.
 */
export const OUTBOX_PUBLISHED_RETENTION_DAYS = 30

export async function purgePublishedOutboxEvents(
  db: ModulaWorkerDb,
  now: Date = new Date(),
  retentionDays: number = OUTBOX_PUBLISHED_RETENTION_DAYS,
  batchSize = 1_000,
): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000)
  const result = await sql`
    DELETE FROM outbox_events
    WHERE id IN (
      SELECT id FROM outbox_events
      WHERE published_at IS NOT NULL AND published_at < ${cutoff}
      ORDER BY published_at
      LIMIT ${batchSize}
    )
  `.execute(db)
  return Number(result.numAffectedRows ?? 0)
}

export async function drainOutboxOnce(db: ModulaWorkerDb, batchSize: number): Promise<number> {
  return db.transaction().execute(async trx => {
    const now = new Date()

    const pending = await trx
      .selectFrom('outbox_events')
      .selectAll()
      .where('published_at', 'is', null)
      .orderBy('created_at')
      .limit(batchSize)
      .forUpdate()
      .skipLocked()
      .execute()

    for (const event of pending) {
      const alreadyEnqueued = await trx
        .selectFrom('background_jobs')
        .select('id')
        .where('job_type', '=', event.event_type)
        // The API enqueue writes `outboxEventId`. This drain writes `outboxId`
        // when it has to create the job itself. Either key means the event
        // already has its worker job.
        .where(sql<boolean>`coalesce(payload ->> 'outboxId', payload ->> 'outboxEventId') = ${event.id}`)
        .executeTakeFirst()

      if (!alreadyEnqueued) {
        const jobId = randomUUID()
        await trx
          .insertInto('background_jobs')
          .values({
            id: jobId,
            job_type: event.event_type,
            payload: {
              outboxId: event.id,
              aggregateType: event.aggregate_type,
              aggregateId: event.aggregate_id,
              ...(event.payload as object),
            },
            status: 'QUEUED',
            action: event.event_type,
            trace_id: event.id,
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
          })
          .execute()
      }

      await trx
        .updateTable('outbox_events')
        .set({published_at: now, attempt_count: sql`attempt_count + 1`})
        .where('id', '=', event.id)
        .where('published_at', 'is', null)
        .execute()
    }

    return pending.length
  })
}
