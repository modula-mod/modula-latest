import {sql} from 'kysely'
import type {ModulaDb} from '../database/client.js'
import {moduleError} from '../modules/module-errors.js'

/**
 * Find 558 — every list knows how much of it you have done, for the one
 * real game list that exists: the Gubic library (082). "Played at some
 * point" is an explicit private mark, separate from dated play sessions.
 * Replays never inflate the count (a game is done once), clearing the
 * mark never erases session history, library membership is not an
 * entitlement, and a withdrawn (no longer published) game stays in the
 * list plainly labelled instead of silently changing the denominator.
 */

export function listProgressTotals(items: {done: boolean; withdrawn: boolean}[]) {
  const total = items.length
  const done = items.filter(item => item.done).length
  return {
    total,
    done,
    withdrawn: items.filter(item => item.withdrawn).length,
    // Null, not 0 or 100, when there is no list to be a percentage of.
    percent: total === 0 ? null : Math.round((done / total) * 100),
    label: `${done} of ${total}`,
  }
}

export class GubicListProgressService {
  constructor(private readonly db: ModulaDb) {}

  async setPlayed(accountId: string, gameId: string, played: unknown) {
    if (typeof played !== 'boolean') throw moduleError('VALIDATION_FAILED', 'played must be a boolean')
    const game = await this.db.selectFrom('greenfield_game_catalogue_entries').selectAll()
      .where('game_id', '=', gameId).executeTakeFirst()
    const inLibrary = await this.db.selectFrom('greenfield_gubic_library_items').select('game_id')
      .where('account_id', '=', accountId).where('game_id', '=', gameId).executeTakeFirst()
    // A published game, or one already in your library (withdrawn since).
    // Anything else is a 404, so drafts never leak through a mark.
    if (!game || (game.publication_status !== 'published' && !inLibrary)) {
      throw moduleError('NOT_FOUND', 'Game not found')
    }
    if (played) {
      await this.db.insertInto('greenfield_gubic_played_marks').values({
        account_id: accountId, game_id: gameId, marked_at: new Date(),
      }).onConflict(oc => oc.columns(['account_id', 'game_id']).doNothing()).execute()
    } else {
      await this.db.deleteFrom('greenfield_gubic_played_marks')
        .where('account_id', '=', accountId).where('game_id', '=', gameId).execute()
    }
    const sessions = await this.sessionCounts(accountId)
    const sessionCount = sessions.get(gameId) ?? 0
    return {
      gameId, playedMark: played, sessionCount,
      // Clearing the mark cannot un-play a dated session.
      done: played || sessionCount > 0,
      private: true,
    }
  }

  private async sessionCounts(accountId: string) {
    const rows = await this.db.selectFrom('greenfield_gubic_play_sessions')
      .select(['game_id', sql<number>`count(*)::int`.as('count')])
      .where('account_id', '=', accountId).groupBy('game_id').execute()
    return new Map(rows.map(row => [row.game_id, Number(row.count)]))
  }

  async libraryProgress(accountId: string, hideDone: boolean) {
    const [library, marks, sessions] = await Promise.all([
      this.db.selectFrom('greenfield_gubic_library_items').selectAll()
        .where('account_id', '=', accountId).orderBy('game_id').execute(),
      this.db.selectFrom('greenfield_gubic_played_marks').selectAll()
        .where('account_id', '=', accountId).execute(),
      this.sessionCounts(accountId),
    ])
    const marked = new Map(marks.map(row => [row.game_id, row.marked_at]))
    const catalogue = library.length === 0 ? [] : await this.db
      .selectFrom('greenfield_game_catalogue_entries').select(['game_id', 'publication_status'])
      .where('game_id', 'in', library.map(row => row.game_id)).execute()
    const status = new Map(catalogue.map(row => [row.game_id, row.publication_status]))
    const items = library.map(row => {
      const sessionCount = sessions.get(row.game_id) ?? 0
      const playedMark = marked.has(row.game_id)
      return {
        gameId: row.game_id,
        playedMark,
        markedAt: marked.get(row.game_id)?.toISOString() ?? null,
        sessionCount,
        lastPlayedAt: row.last_played_at?.toISOString() ?? null,
        done: playedMark || sessionCount > 0,
        withdrawn: status.get(row.game_id) !== 'published',
        // In your library is a list entry, never proof of entitlement.
        entitlement: 'not_asserted' as const,
      }
    })
    return {
      list: 'gubic-library',
      private: true,
      progress: listProgressTotals(items),
      items: hideDone ? items.filter(item => !item.done) : items,
    }
  }
}
