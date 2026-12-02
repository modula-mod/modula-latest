import {randomBytes} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaWorkerDb} from '../database.js'

/**
 * Reaper for expired mail leases.
 *
 * Unlike `background_jobs` and `greenfield_event_deliveries`, the mail
 * tables carry no `lease_expires_at` column: `greenfield_mail_identity_requests`
 * (migration 034) and `greenfield_mail_jobs` record a lease only by flipping
 * state (`leased` / `sending`) and stamping `updated_at` / `sending_at`.
 * The background-jobs reaper (`jobs/claim.ts`) revives a dead *dispatch* job,
 * but nothing revived the *request* / *mail-job* rows underneath it: when a
 * lease never completed (worker crash / deploy cutover mid-lease) the
 * re-dispatched job hit the still-`leased` request, errored transiently,
 * and exhausted its 3 attempts — dead-lettering while the request stayed
 * `leased` forever and the identity stayed `provisioning` forever. The API
 * re-provision path only supersedes `failed` requests, so a stuck identity
 * could never self-heal.
 *
 * Staleness is therefore judged on age alone: a row is stale when its lease
 * stamp is older than `staleAfterMs`. The default (60 s) is 2x the hard
 * ceiling on a live attempt — the runner kills the await at `job.timeout_ms`
 * (30 s default) — so a live claim is never reaped, while a dead lease is
 * reaped ~60-90 s after the crash on the 30 s reap tick, before the
 * background job's 3rd (last) attempt at ~2 min, so the in-flight retry loop
 * can claim the freed row and complete instead of dead-lettering.
 *
 * Both reapers mirror the existing shapes: a single transaction,
 * `FOR UPDATE SKIP LOCKED`, batch limit 100, `Promise<number>` return.
 */

export const MAIL_LEASE_STALE_AFTER_MS_DEFAULT = 60_000

export const MAIL_REQUEST_LEASE_EXPIRED_CODE = 'MAIL_REQUEST_LEASE_EXPIRED'
const MAIL_REQUEST_LEASE_EXPIRED_MESSAGE = 'Mail identity request lease expired before completion'
const MAIL_JOB_LEASE_EXPIRED_MESSAGE = 'Mail job lease expired before completion'

const LEASE_REAP_BATCH_LIMIT = 100

/**
 * Reaps `leased` identity requests whose `updated_at` is stale: the request
 * goes to `failed` (claimable again, so the retry loop unblocks) with a
 * `mail_identity.request_lease_expired` event. For `provision` requests
 * only, a still-`provisioning` identity goes to `failed` with
 * `retry_count + 1` — mirroring `ModulaMailProvisioner.failRequest` — which
 * unblocks the API re-provision path. Other request types leave the identity
 * alone (e.g. a stale `forward` must not fail an `active` identity).
 */
export async function reapExpiredMailIdentityRequestLeases(
  db: ModulaWorkerDb,
  staleAfterMs: number = MAIL_LEASE_STALE_AFTER_MS_DEFAULT,
  now: Date = new Date(),
): Promise<number> {
  const staleBefore = new Date(now.getTime() - staleAfterMs)
  return db.transaction().execute(async trx => {
    const expired = await trx
      .selectFrom('greenfield_mail_identity_requests')
      .selectAll()
      .where('state', '=', 'leased')
      .where('updated_at', '<=', staleBefore)
      .orderBy('updated_at')
      .limit(LEASE_REAP_BATCH_LIMIT)
      .forUpdate()
      .skipLocked()
      .execute()
    for (const request of expired) {
      await trx
        .updateTable('greenfield_mail_identity_requests')
        .set({
          state: 'failed',
          last_error_code: MAIL_REQUEST_LEASE_EXPIRED_CODE,
          last_error_message: MAIL_REQUEST_LEASE_EXPIRED_MESSAGE,
          failed_at: now,
          updated_at: now,
        })
        .where('request_id', '=', request.request_id)
        .execute()
      if (request.request_type === 'provision') {
        await trx
          .updateTable('greenfield_mail_identities')
          .set({
            state: 'failed',
            retry_count: sql<number>`retry_count + 1`,
            last_error_code: MAIL_REQUEST_LEASE_EXPIRED_CODE,
            last_error_message: MAIL_REQUEST_LEASE_EXPIRED_MESSAGE,
            failed_at: now,
            updated_at: now,
          })
          .where('mail_identity_id', '=', request.mail_identity_id)
          .where('state', '=', 'provisioning')
          .execute()
      }
      await trx
        .insertInto('greenfield_mail_identity_events')
        .values({
          event_id: `mail-event-${randomBytes(16).toString('hex')}`,
          mail_identity_id: request.mail_identity_id,
          account_id: request.account_id,
          event_type: 'mail_identity.request_lease_expired',
          actor_account_id: null,
          service_actor: 'modula-mail-lease-reaper',
          metadata: sql<unknown>`${JSON.stringify({
            code: MAIL_REQUEST_LEASE_EXPIRED_CODE,
            requestType: request.request_type,
            attemptCount: request.attempt_count,
          })}::jsonb`,
          created_at: now,
        })
        .execute()
    }
    return expired.length
  })
}

/**
 * Reaps `sending` mail jobs whose `sending_at` is stale, mirroring
 * `handleMailDeliver`'s own failure path exactly: back to `retrying` with
 * `failure_category 'temporary'`, or `dead-letter` (with `dead_lettered_at`)
 * once `attempt_count >= maximum_attempts`.
 */
export async function reapExpiredMailJobLeases(
  db: ModulaWorkerDb,
  staleAfterMs: number = MAIL_LEASE_STALE_AFTER_MS_DEFAULT,
  now: Date = new Date(),
): Promise<number> {
  const staleBefore = new Date(now.getTime() - staleAfterMs)
  return db.transaction().execute(async trx => {
    const expired = await trx
      .selectFrom('greenfield_mail_jobs')
      .selectAll()
      .where('status', '=', 'sending')
      .where('sending_at', '<=', staleBefore)
      .orderBy('sending_at')
      .limit(LEASE_REAP_BATCH_LIMIT)
      .forUpdate()
      .skipLocked()
      .execute()
    for (const job of expired) {
      const exhausted = job.attempt_count >= job.maximum_attempts
      await trx
        .updateTable('greenfield_mail_jobs')
        .set({
          status: exhausted ? 'dead-letter' : 'retrying',
          failure_category: 'temporary',
          failure_message: MAIL_JOB_LEASE_EXPIRED_MESSAGE,
          failed_at: now,
          dead_lettered_at: exhausted ? now : null,
          updated_at: now,
        })
        .where('mail_job_id', '=', job.mail_job_id)
        .execute()
    }
    return expired.length
  })
}
