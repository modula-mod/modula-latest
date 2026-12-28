import {boundedErrorCode, safeFailureMessage} from '../jobs/errors.js'
import {sql} from 'kysely'
import type {Database, ModulaWorkerDb} from '../database.js'

export type ClaimedEventDelivery = Database['greenfield_event_deliveries']

export async function claimNextEventDelivery(
  db: ModulaWorkerDb,
  workerId: string,
  leaseDurationMs: number,
): Promise<ClaimedEventDelivery | undefined> {
  const now = new Date()
  const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs)

  const result = await sql<ClaimedEventDelivery>`
    UPDATE greenfield_event_deliveries
    SET
      status = 'leased',
      lease_owner = ${workerId},
      lease_expires_at = ${leaseExpiresAt},
      attempt_count = attempt_count + 1,
      updated_at = ${now}
    WHERE delivery_id = (
      SELECT delivery_id
      FROM greenfield_event_deliveries
      WHERE status IN ('pending', 'retrying') AND available_at <= ${now}
      ORDER BY available_at, created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING *
  `.execute(db)

  return result.rows[0]
}

export async function markEventDeliveryProcessing(
  db: ModulaWorkerDb,
  deliveryId: string,
  workerId: string,
  now: Date = new Date(),
): Promise<void> {
  const row = await db
    .updateTable('greenfield_event_deliveries')
    .set({status: 'processing', updated_at: now})
    .where('delivery_id', '=', deliveryId)
    .where('status', '=', 'leased')
    .where('lease_owner', '=', workerId)
    .returning('delivery_id')
    .executeTakeFirst()
  assertEventDeliveryLeaseTransition(row, deliveryId, workerId)
}

/**
 * Reclaims deliveries whose lease has expired without being completed
 * (worker crashed or hung mid-delivery). Exhausted deliveries are
 * dead-lettered; the rest return to the explicit retrying state. Mirrors
 * reapExpiredLeases in jobs/claim.ts: without the exhausted check a poison
 * delivery whose handler crashes or always outlives its lease is reaped,
 * reclaimed and reaped forever.
 */
export async function reapExpiredEventDeliveryLeases(db: ModulaWorkerDb, now: Date = new Date()): Promise<number> {
  return db.transaction().execute(async trx => {
    const expired = await trx
      .selectFrom('greenfield_event_deliveries')
      .selectAll()
      .where('status', 'in', ['leased', 'processing'])
      .where('lease_expires_at', 'is not', null)
      .where('lease_expires_at', '<=', now)
      .orderBy('lease_expires_at')
      .limit(100)
      .forUpdate()
      .skipLocked()
      .execute()
    for (const delivery of expired) {
      const exhausted = delivery.attempt_count >= delivery.maximum_attempts
      await trx
        .updateTable('greenfield_event_deliveries')
        .set({
          status: exhausted ? 'dead_lettered' : 'retrying',
          lease_owner: null,
          lease_expires_at: null,
          available_at: now,
          failure_code: 'LEASE_EXPIRED',
          failure_message: exhausted
            ? 'Subscriber lease expired before completion and maximum attempts were exhausted'
            : 'Subscriber lease expired before completion',
          updated_at: now,
        })
        .where('delivery_id', '=', delivery.delivery_id)
        .execute()
    }
    return expired.length
  })
}

export async function completeEventDelivery(
  db: ModulaWorkerDb,
  deliveryId: string,
  workerId: string,
  now: Date = new Date(),
): Promise<void> {
  const row = await db
    .updateTable('greenfield_event_deliveries')
    .set({
      status: 'completed',
      delivered_at: now,
      updated_at: now,
      lease_owner: null,
      lease_expires_at: null,
      failure_code: null,
      failure_message: null,
    })
    .where('delivery_id', '=', deliveryId)
    .where('status', 'in', ['leased', 'processing'])
    .where('lease_owner', '=', workerId)
    .returning('delivery_id')
    .executeTakeFirst()
  assertEventDeliveryLeaseTransition(row, deliveryId, workerId)
}

/**
 * Moves a delivery this worker still owns from leased/processing to
 * retrying. Accepting leased covers a failure after claim and before
 * markEventDeliveryProcessing so the original error is recorded instead of
 * a false EVENT_DELIVERY_LEASE_LOST.
 */
export async function scheduleEventDeliveryRetry(
  db: ModulaWorkerDb,
  deliveryId: string,
  workerId: string,
  availableAt: Date,
  failureCode: string,
  failureMessage: string,
  now: Date = new Date(),
): Promise<void> {
  const row = await db
    .updateTable('greenfield_event_deliveries')
    .set({
      status: 'retrying',
      available_at: availableAt,
      failure_code: boundedErrorCode(failureCode),
      failure_message: safeFailureMessage(failureMessage),
      lease_owner: null,
      lease_expires_at: null,
      updated_at: now,
    })
    .where('delivery_id', '=', deliveryId)
    .where('status', 'in', ['leased', 'processing'])
    .where('lease_owner', '=', workerId)
    .returning('delivery_id')
    .executeTakeFirst()
  assertEventDeliveryLeaseTransition(row, deliveryId, workerId)
}

export async function deadLetterEventDelivery(
  db: ModulaWorkerDb,
  deliveryId: string,
  workerId: string,
  failureCode: string,
  failureMessage: string,
  now: Date = new Date(),
): Promise<void> {
  const row = await db
    .updateTable('greenfield_event_deliveries')
    .set({
      status: 'dead_lettered',
      failure_code: boundedErrorCode(failureCode),
      failure_message: safeFailureMessage(failureMessage),
      lease_owner: null,
      lease_expires_at: null,
      updated_at: now,
    })
    .where('delivery_id', '=', deliveryId)
    .where('status', 'in', ['leased', 'processing'])
    .where('lease_owner', '=', workerId)
    .returning('delivery_id')
    .executeTakeFirst()
  assertEventDeliveryLeaseTransition(row, deliveryId, workerId)
}

function assertEventDeliveryLeaseTransition(
  row: {delivery_id: string} | undefined,
  deliveryId: string,
  workerId: string,
): void {
  if (!row) {
    throw Object.assign(new Error(`Event delivery lease is no longer owned by worker ${workerId}`), {
      code: 'EVENT_DELIVERY_LEASE_LOST',
      deliveryId,
    })
  }
}
