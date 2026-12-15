import type {ModulaDb} from '../database/client.js'
import {uuidv7} from '../lib/uuidv7.js'
import {moduleError} from '../modules/module-errors.js'

/**
 * Find 501 — game timeline markers before clipping.
 *
 * A marker is a private timestamp on a real Gubic play session (082):
 * the player marking a moment, or the game declaring an event while
 * the session is active. That is the whole feature here, on purpose.
 * Recording does not exist in Modula yet, so there is no capture
 * switch to default on, no media, no clip and no share link — every
 * response says recording is off and why, instead of a client
 * inventing a recorder around these timestamps. When real capture
 * arrives it must stay off by default, game-scoped (never
 * desktop-wide), consented for other people's voices and capped for
 * storage; none of that is claimed here.
 *
 * Offsets are checked against the server's own session clock, so a
 * client cannot plant markers in a future the session never reached.
 */

export const GUBIC_MARKER_MAX_PER_SESSION = 500
export const GUBIC_RECORDING_STATE = {
  enabled: false,
  state: 'off',
  reason: 'recording_not_built',
  defaultOn: false,
} as const

export type MarkerSource = 'player' | 'game'

export function cleanMarkerInput(input: Record<string, unknown>): {
  source: MarkerSource
  offsetMs: number | null
  label: string | null
  eventKey: string | null
} {
  const source = input.source ?? 'player'
  if (source !== 'player' && source !== 'game') {
    throw moduleError('VALIDATION_FAILED', 'Marker source must be player or game')
  }
  let offsetMs: number | null = null
  if (input.offsetMs !== undefined && input.offsetMs !== null) {
    if (typeof input.offsetMs !== 'number' || !Number.isInteger(input.offsetMs) || input.offsetMs < 0 || input.offsetMs > 86_400_000) {
      throw moduleError('VALIDATION_FAILED', 'Marker offset is not valid')
    }
    offsetMs = input.offsetMs
  }
  let label: string | null = null
  if (input.label !== undefined && input.label !== null) {
    if (typeof input.label !== 'string' || input.label.trim().length < 1 || input.label.trim().length > 120) {
      throw moduleError('VALIDATION_FAILED', 'Marker label must be 1 to 120 characters')
    }
    label = input.label.trim()
  }
  let eventKey: string | null = null
  if (source === 'game') {
    if (typeof input.eventKey !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(input.eventKey)) {
      throw moduleError('VALIDATION_FAILED', 'A game marker needs a valid event key')
    }
    eventKey = input.eventKey
  } else if (input.eventKey !== undefined && input.eventKey !== null) {
    throw moduleError('VALIDATION_FAILED', 'Only a game marker carries an event key')
  }
  return {source, offsetMs, label, eventKey}
}

/** How far the server clock says this session actually got. */
export function sessionElapsedMs(
  session: {started_at: Date; ended_at: Date | null; duration_seconds: number | null},
  now = new Date(),
): number {
  if (session.ended_at) {
    return session.duration_seconds !== null
      ? session.duration_seconds * 1000
      : Math.max(0, session.ended_at.getTime() - session.started_at.getTime())
  }
  return Math.max(0, Math.min(86_400_000, now.getTime() - session.started_at.getTime()))
}

export class GubicMarkersService {
  constructor(private readonly db: ModulaDb) {}

  private async ownedSession(accountId: string, sessionId: string) {
    const session = await this.db.selectFrom('greenfield_gubic_play_sessions').selectAll()
      .where('session_id', '=', sessionId).where('account_id', '=', accountId).executeTakeFirst()
    if (!session) throw moduleError('NOT_FOUND', 'Play session not found')
    return session
  }

  private present(row: {
    marker_id: string; session_id: string; source: string; offset_ms: string | number
    label: string | null; event_key: string | null; created_at: Date
  }) {
    return {
      markerId: row.marker_id,
      sessionId: row.session_id,
      source: row.source as MarkerSource,
      offsetMs: Number(row.offset_ms),
      label: row.label,
      eventKey: row.event_key,
      createdAt: row.created_at.toISOString(),
    }
  }

  async list(accountId: string, sessionId: string) {
    const session = await this.ownedSession(accountId, sessionId)
    const rows = await this.db.selectFrom('greenfield_gubic_session_markers').selectAll()
      .where('session_id', '=', sessionId).where('account_id', '=', accountId)
      .orderBy('offset_ms').orderBy('created_at').orderBy('marker_id').execute()
    return {
      sessionId,
      gameId: session.game_id,
      sessionStatus: session.status,
      markers: rows.map(row => this.present(row)),
      recording: GUBIC_RECORDING_STATE,
    }
  }

  async add(accountId: string, sessionId: string, input: Record<string, unknown>, now = new Date()) {
    const marker = cleanMarkerInput(input)
    const session = await this.ownedSession(accountId, sessionId)
    if (session.status === 'abandoned') {
      throw moduleError('CONFLICT', 'An abandoned session takes no new markers')
    }
    if (marker.source === 'game' && session.status !== 'active') {
      throw moduleError('CONFLICT', 'A game can only mark a session that is still being played')
    }
    const elapsed = sessionElapsedMs(session, now)
    // No offset given means "now" on the server clock while playing;
    // after the session the player must say where the moment was.
    const offsetMs = marker.offsetMs ?? (session.status === 'active' ? elapsed : null)
    if (offsetMs === null) {
      throw moduleError('VALIDATION_FAILED', 'Say where in the finished session this moment was')
    }
    if (offsetMs > elapsed) {
      throw moduleError('VALIDATION_FAILED', 'That moment is later than the session reached')
    }
    const markerId = uuidv7()
    await this.db.transaction().execute(async trx => {
      const existing = await trx.selectFrom('greenfield_gubic_session_markers').select('marker_id')
        .where('session_id', '=', sessionId).execute()
      if (existing.length >= GUBIC_MARKER_MAX_PER_SESSION) {
        throw moduleError('CONFLICT', `At most ${GUBIC_MARKER_MAX_PER_SESSION} markers on one session`)
      }
      await trx.insertInto('greenfield_gubic_session_markers').values({
        marker_id: markerId, session_id: sessionId, account_id: accountId,
        source: marker.source, offset_ms: offsetMs, label: marker.label,
        event_key: marker.eventKey, created_at: now,
      }).execute()
    })
    const row = await this.db.selectFrom('greenfield_gubic_session_markers').selectAll()
      .where('marker_id', '=', markerId).executeTakeFirstOrThrow()
    return {...this.present(row), recording: GUBIC_RECORDING_STATE}
  }

  async remove(accountId: string, sessionId: string, markerId: string) {
    await this.ownedSession(accountId, sessionId)
    const deleted = await this.db.deleteFrom('greenfield_gubic_session_markers')
      .where('marker_id', '=', markerId).where('session_id', '=', sessionId)
      .where('account_id', '=', accountId).executeTakeFirst()
    if (Number(deleted.numDeletedRows) === 0) throw moduleError('NOT_FOUND', 'Marker not found')
    return {deleted: true, markerId}
  }
}
