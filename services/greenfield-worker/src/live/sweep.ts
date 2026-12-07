import type {ModulaWorkerDb} from '../database.js'

/**
 * P1 LIVE sweeper (worker periodic pass, GF-OPS-01(c) shape like the news
 * ingest and trending passes): the API never ends a stream on its own —
 * the worker owns lifecycle enforcement so a crashed API process cannot
 * leave a stream live forever.
 *
 * Two enforcements, both idempotent (status-guarded updates):
 *  1. A live stream past its max duration (default 4h, IG parity) is
 *     ended: status live -> ended, ended_at = now. Recording failure never
 *     blocks ending — there is no recording step here at all; the replay
 *     is P7's egress path, not the sweeper's.
 *  2. A scheduled stream whose host never arrived is auto-cancelled 15
 *     minutes after its scheduled time.
 *
 * Runs on its own timer (MODULA_WORKER_LIVE_SWEEP_INTERVAL_MS, default
 * 60 s); a failed pass is logged and counted, never fatal.
 */
export const LIVE_SCHEDULE_AUTO_CANCEL_MS = 15 * 60_000

export type LiveSweepResult = {
  endedOverlong: number
  cancelledStaleScheduled: number
}

export async function runLiveSweepPass(
  db: ModulaWorkerDb,
  options: {maxDurationMinutes: number; now?: Date},
): Promise<LiveSweepResult> {
  const now = options.now ?? new Date()
  const maxDurationMs = options.maxDurationMinutes * 60_000
  const overlongCutoff = new Date(now.getTime() - maxDurationMs)
  const staleCutoff = new Date(now.getTime() - LIVE_SCHEDULE_AUTO_CANCEL_MS)

  const ended = await db
    .updateTable('live_streams')
    .set({status: 'ended', ended_at: now, updated_at: now})
    .where('status', '=', 'live')
    .where('started_at', '<', overlongCutoff)
    .returning('id')
    .execute()
  if (ended.length > 0) {
    const ids = ended.map(row => row.id)
    await db.deleteFrom('live_stream_viewers').where('stream_id', 'in', ids).execute()
  }

  const cancelled = await db
    .updateTable('live_streams')
    .set({status: 'cancelled', updated_at: now})
    .where('status', '=', 'scheduled')
    .where('scheduled_for', 'is not', null)
    .where('scheduled_for', '<', staleCutoff)
    .returning('id')
    .execute()

  return {endedOverlong: ended.length, cancelledStaleScheduled: cancelled.length}
}
