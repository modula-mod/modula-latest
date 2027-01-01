import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'

/**
 * Burst calming for Modula's own notifications (find 472, migration 188).
 *
 * The coalescing itself lives in the push-enqueue trigger, so every
 * producer is covered and no producer can opt itself out. This service is
 * only the identity's own switch and status: opt in or out, see what is
 * being calmed right now, and end calming immediately. Ending or disabling
 * flushes any queued summary to due-now (the count is real and Activity
 * was always complete) rather than dropping it. Only Modula's own sending
 * is affected; no operating-system notification control is claimed, and
 * Focus Do Not Disturb / quiet hours still defer the summary at dispatch
 * exactly as they defer any push.
 */
export class NotificationBurstCalming {
  constructor(private readonly db: ModulaDb) {}

  async status(actorId: string) {
    const pref = await sql<any>`
      SELECT enabled, suppressed_until FROM notification_burst_calming
      WHERE recipient_actor_id = ${actorId}`.execute(this.db)
    const windows = await sql<any>`
      SELECT w.category, w.coalesced_count, w.window_ends_at
      FROM notification_burst_windows w
      JOIN push_deliveries d ON d.id = w.summary_delivery_id AND d.status = 'queued'
      WHERE w.recipient_actor_id = ${actorId} AND w.window_ends_at > NOW()
      ORDER BY w.category`.execute(this.db)
    return {
      enabled: Boolean(pref.rows[0]?.enabled),
      calming: windows.rows.map(row => ({
        category: row.category,
        coalescedCount: row.coalesced_count,
        windowEndsAt: row.window_ends_at instanceof Date ? row.window_ends_at.toISOString() : row.window_ends_at,
      })),
      rule: 'After 3 standard notifications of one kind in 10 minutes, further ones join one quiet summary. Mentions, replies, security, live and anything you marked Always interrupt still arrive individually, and Activity always has everything.',
    }
  }

  async setEnabled(actorId: string, enabled: unknown) {
    if (typeof enabled !== 'boolean') {
      throw Object.assign(new Error('enabled must be a boolean'), {code: 'VALIDATION_FAILED'})
    }
    await this.db.transaction().execute(async trx => {
      await sql`
        INSERT INTO notification_burst_calming (recipient_actor_id, enabled, suppressed_until, updated_at)
        VALUES (${actorId}, ${enabled}, NULL, NOW())
        ON CONFLICT (recipient_actor_id) DO UPDATE
          SET enabled = EXCLUDED.enabled, suppressed_until = NULL, updated_at = NOW()`.execute(trx)
      if (!enabled) await this.flush(trx, actorId)
    })
    return this.status(actorId)
  }

  /** End calming now: summaries become due, and the same burst cannot
   * re-trigger for 10 minutes. The opt-in itself stays on. */
  async endNow(actorId: string) {
    await this.db.transaction().execute(async trx => {
      await this.flush(trx, actorId)
      await sql`
        UPDATE notification_burst_calming
        SET suppressed_until = NOW() + INTERVAL '10 minutes', updated_at = NOW()
        WHERE recipient_actor_id = ${actorId}`.execute(trx)
    })
    return this.status(actorId)
  }

  private async flush(trx: any, actorId: string) {
    await sql`
      UPDATE push_deliveries SET next_attempt_at = NOW(), updated_at = NOW()
      WHERE id IN (SELECT summary_delivery_id FROM notification_burst_windows
                   WHERE recipient_actor_id = ${actorId})
        AND status = 'queued'`.execute(trx)
    await sql`DELETE FROM notification_burst_windows WHERE recipient_actor_id = ${actorId}`.execute(trx)
  }
}
