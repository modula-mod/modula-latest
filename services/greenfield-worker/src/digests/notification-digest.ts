import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaWorkerDb} from '../database.js'

/**
 * Low-priority notification digest (find 30, migration 185).
 *
 * Rows the classifier recorded as `digest` or `held` carry a due instant
 * (18:00 in the identity's saved time zone, or the end of a snooze). This
 * pass, run on the existing digest interval in main.ts, bundles every due
 * unread row per identity into ONE summary push delivery -- a count only,
 * never bodies -- and stamps digest_bundled_at in the same transaction, so
 * a crash can neither lose the bundle nor send it twice. Delivery itself
 * runs through runPushPass, so the master push toggle, quiet hours and
 * Focus Do Not Disturb deferral are enforced exactly as for any push; an
 * identity with no device or web subscription simply keeps the rows in
 * Activity, bundled, with no push invented for them.
 *
 * Due rows already read are stamped bundled without a push: the person has
 * seen them, so a summary would be noise.
 *
 * The tray holds its rows out of the digest too (find 488): a cleared row
 * (dismissed_at) and a row snoozed past now are neither claimed nor
 * stamped, so clearing or snoozing never produces a summary push, and a
 * restored or unsnoozed row simply joins the next due pass.
 *
 * Admin announcement mirrors never digest-push: admin-sends.ts enqueued
 * the broadcast push directly and the Activity copy is in-app only. The
 * migration-185 classifier gives them no digest_due_at; this pass also
 * stamps any such row that somehow carries one, without a push, rather
 * than leaving it due forever or counting it in a summary. The test is
 * the type, not channels -- social and live rows are in-app too.
 */
export async function runNotificationDigestPass(
  db: ModulaWorkerDb,
  options: {now?: Date; limit?: number} = {},
): Promise<{bundled: number; digestsQueued: number; alreadyRead: number}> {
  const now = options.now ?? new Date()
  const limit = options.limit ?? 2000
  return db.transaction().execute(async trx => {
    await sql`
      UPDATE notifications SET digest_bundled_at = ${now}
      WHERE id IN (
        SELECT id FROM notifications
        WHERE type = 'admin_announcement'
          AND digest_due_at IS NOT NULL AND digest_bundled_at IS NULL
          AND digest_due_at <= ${now} AND deleted_at IS NULL
          AND dismissed_at IS NULL AND (snoozed_until IS NULL OR snoozed_until <= ${now})
        LIMIT ${limit} FOR UPDATE SKIP LOCKED
      )`.execute(trx)

    const read = await sql<{id: string}>`
      UPDATE notifications SET digest_bundled_at = ${now}
      WHERE id IN (
        SELECT id FROM notifications
        WHERE digest_due_at IS NOT NULL AND digest_bundled_at IS NULL
          AND digest_due_at <= ${now} AND type <> 'admin_announcement' AND read_at IS NOT NULL AND deleted_at IS NULL
          AND dismissed_at IS NULL AND (snoozed_until IS NULL OR snoozed_until <= ${now})
        LIMIT ${limit} FOR UPDATE SKIP LOCKED
      ) RETURNING id`.execute(trx)

    const claimed = await sql<{id: string; recipient_actor_id: string}>`
      UPDATE notifications SET digest_bundled_at = ${now}
      WHERE id IN (
        SELECT id FROM notifications
        WHERE digest_due_at IS NOT NULL AND digest_bundled_at IS NULL
          AND digest_due_at <= ${now} AND type <> 'admin_announcement' AND read_at IS NULL AND deleted_at IS NULL
          AND dismissed_at IS NULL AND (snoozed_until IS NULL OR snoozed_until <= ${now})
        ORDER BY digest_due_at, id
        LIMIT ${limit} FOR UPDATE SKIP LOCKED
      ) RETURNING id, recipient_actor_id`.execute(trx)

    const counts = new Map<string, number>()
    for (const row of claimed.rows) counts.set(row.recipient_actor_id, (counts.get(row.recipient_actor_id) ?? 0) + 1)

    let digestsQueued = 0
    for (const [recipient, count] of counts) {
      const reachable = await sql<{ok: boolean}>`
        SELECT (EXISTS (SELECT 1 FROM push_device_tokens t WHERE t.actor_id = ${recipient} AND t.disabled_at IS NULL)
             OR EXISTS (SELECT 1 FROM web_push_subscriptions s WHERE s.actor_id = ${recipient} AND s.disabled_at IS NULL)) AS ok`.execute(trx)
      if (!reachable.rows[0]?.ok) continue
      const body = count === 1 ? '1 notification in your digest' : `${count} notifications in your digest`
      await sql`
        INSERT INTO push_deliveries (id, recipient_actor_id, notification_id, category, actor_id, title, body, deep_link, thread_id, data, status, attempts, next_attempt_at, created_at, updated_at)
        VALUES (${randomUUID()}, ${recipient}, NULL, 'system', NULL, 'Your digest', ${body}, 'modula://activity',
          ${`notification-digest:${recipient}`},
          ${JSON.stringify({kind: 'notification-digest', count})}::jsonb,
          'queued', 0, ${now}, ${now}, ${now})`.execute(trx)
      digestsQueued += 1
    }
    return {bundled: claimed.rows.length, digestsQueued, alreadyRead: read.rows.length}
  })
}
