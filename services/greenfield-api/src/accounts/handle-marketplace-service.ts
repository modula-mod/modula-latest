import {createHash} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../database/client.js'
import {
  canonicalHandle,
  handleInvalidReason,
  resolveHandle,
  type HandleResolution,
} from './handle.js'
import {handleRarity, type HandleRarity} from './handle-rarity.js'

/**
 * Handles v1 (design 2.1/2.5): signed-in exact-handle check, truthful
 * status, structure-only rarity for available handles, and a private
 * watchlist. There is deliberately NO buying, selling, price, offer,
 * escrow, transfer, browsing of available handles, bulk search or
 * suggestion anywhere in this service — a feed of free short handles is
 * a squatting catalogue, and no response may imply money or
 * ownership-for-sale. Watching confers no claim, hold or priority, and
 * there are no release notifications in v1 (push-on-release to all
 * watchers is a sniping race); status refreshes on read.
 *
 * Rate limits are the real anti-enumeration constraint and are DURABLE
 * (greenfield_auth_rate_limits, the password-throttle precedent):
 * in-memory Fastify limits reset on deploy and do not survive a second
 * instance. Searched strings are intent data — only counts are stored,
 * keyed by account and by a hash of the IP, never the handle. Expired
 * handle-limit rows are pruned opportunistically on every charge, so a
 * hashed-IP key (unsalted SHA-256, dictionary-reversible for IPv4)
 * outlives its window by at most the retention below rather than
 * forever; there is no general server secret in config to salt with,
 * and inventing a new deploy-time secret for this alone was not worth
 * it. The watchlist PUT spends the SAME budget as the check: it
 * freshly resolves an arbitrary exact handle and returns the full
 * signed-in answer, so leaving it on the in-memory write limit alone
 * made PUT/DELETE cycling an unmetered status oracle past 300/day
 * (independent review of #441, blocker 2). Normal use — check, then
 * watch — costs two of 300.
 *
 * DEFAULTS FLAGGED FOR ANDREI (design 2.9.5): 30 checks/min and
 * 300/day per account, 60/min per IP backstop, watchlist cap 25.
 */

export const HANDLE_CHECK_PER_MINUTE = 30
export const HANDLE_CHECK_PER_DAY = 300
export const HANDLE_CHECK_IP_PER_MINUTE = 60
export const HANDLE_WATCHLIST_CAP = 25

export type HandleCheckResult = HandleResolution & {
  rarity: HandleRarity | null
  watching: boolean
}

function domainError(code: string, message: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), {code, ...extra})
}

export class HandleMarketplaceService {
  constructor(
    private readonly db: ModulaDb,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** One durable fixed window: atomically count, refuse past the limit. The window never extends on a refused attempt. */
  private async countCheck(key: string, purpose: string, limit: number, windowSeconds: number): Promise<void> {
    const now = this.clock()
    const windowFloor = new Date(now.getTime() - windowSeconds * 1000)
    const result = await sql<{attempt_count: number; window_started_at: Date}>`
      INSERT INTO greenfield_auth_rate_limits AS l (rate_limit_key, purpose, window_started_at, attempt_count, blocked_until, updated_at)
      VALUES (${key}, ${purpose}, ${now}, 1, NULL, ${now})
      ON CONFLICT (rate_limit_key, purpose) DO UPDATE SET
        attempt_count = CASE WHEN l.window_started_at <= ${windowFloor} THEN 1 ELSE l.attempt_count + 1 END,
        window_started_at = CASE WHEN l.window_started_at <= ${windowFloor} THEN EXCLUDED.window_started_at ELSE l.window_started_at END,
        blocked_until = NULL,
        updated_at = EXCLUDED.updated_at
      RETURNING attempt_count, window_started_at
    `.execute(this.db)
    const row = result.rows[0]
    if (row && Number(row.attempt_count) > limit) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((new Date(row.window_started_at).getTime() + windowSeconds * 1000 - now.getTime()) / 1000),
      )
      throw domainError('RATE_LIMITED', 'Too many handle checks. Try again in a bit.', {retryAfterSeconds})
    }
  }

  private async enforceCheckLimits(accountId: string, ip: string | null): Promise<void> {
    // Retention: the longest window is a day, so a row whose window
    // started over 48h ago is expired for every purpose here and its
    // last use was over a day ago. Handle purposes only — auth rows in
    // the shared table are not this service's to delete.
    await this.db
      .deleteFrom('greenfield_auth_rate_limits')
      .where('purpose', 'like', 'handle_check%')
      .where('window_started_at', '<', new Date(this.clock().getTime() - 48 * 60 * 60 * 1000))
      .execute()
    await this.countCheck(`account:${accountId}`, 'handle_check_minute', HANDLE_CHECK_PER_MINUTE, 60)
    await this.countCheck(`account:${accountId}`, 'handle_check_day', HANDLE_CHECK_PER_DAY, 24 * 60 * 60)
    if (ip) {
      const ipHash = createHash('sha256').update(`handle-check:${ip}`).digest('hex')
      await this.countCheck(`ip:${ipHash}`, 'handle_check_ip_minute', HANDLE_CHECK_IP_PER_MINUTE, 60)
    }
  }

  private present(resolution: HandleResolution, watching: boolean): HandleCheckResult {
    return {
      ...resolution,
      // Rarity ONLY for available handles: we do not grade other
      // people's names or paint targets on claimed ones.
      rarity: resolution.status === 'available' ? handleRarity(resolution.handle) : null,
      watching,
    }
  }

  /**
   * Exact-handle check. Invalid input is an answer (200, status
   * invalid), not an error; the route schema rejects only non-string /
   * oversized bodies. Every check spends rate budget, valid or not —
   * the limiter is what makes enumeration slow, and exempting invalid
   * strings would not change that, only complicate it.
   */
  async check(accountId: string, raw: string, ip: string | null): Promise<HandleCheckResult> {
    await this.enforceCheckLimits(accountId, ip)
    const resolution = await resolveHandle(this.db, raw, {forAccountId: accountId, allowOwnReclaim: true, now: this.clock()})
    const watched = await this.db
      .selectFrom('greenfield_handle_watchlist')
      .select('handle')
      .where('account_id', '=', accountId)
      .where('handle', '=', resolution.handle)
      .executeTakeFirst()
    // Exactly the design 2.5 shape (native #605 pinned): handle,
    // status, reasonCode?, isCurrent?, rarity|null, watching.
    return this.present(resolution, Boolean(watched))
  }

  async watchlist(accountId: string) {
    const rows = await this.db
      .selectFrom('greenfield_handle_watchlist')
      .select(['handle', 'created_at'])
      .where('account_id', '=', accountId)
      .orderBy('created_at', 'asc')
      .execute()
    // Freshly resolved on every read (max 25 resolutions — fine). A
    // cached status is never served as if live.
    const items = []
    for (const row of rows) {
      const resolution = await resolveHandle(this.db, row.handle, {forAccountId: accountId, allowOwnReclaim: true, now: this.clock()})
      items.push({...this.present(resolution, true), addedAt: row.created_at.toISOString()})
    }
    return {items}
  }

  async watch(accountId: string, raw: string, ip: string | null): Promise<HandleCheckResult & {addedAt: string}> {
    // Charged before validation and resolution, exactly like the check:
    // this route returns the same truthful status for an arbitrary
    // handle, so every attempt spends the shared durable budget and an
    // exhausted budget refuses with 429 before anything is resolved or
    // written. The charge is outside the watchlist transaction on
    // purpose — a refused or rolled-back watch still spent the budget.
    await this.enforceCheckLimits(accountId, ip)
    const handle = canonicalHandle(raw)
    if (handleInvalidReason(handle) !== null) throw domainError('VALIDATION_FAILED', 'That is not a valid handle')
    return this.db.transaction().execute(async trx => {
      // Serialise this account's watchlist writes so the cap cannot be
      // raced past; the primary key is the idempotency backstop.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'handle-watchlist:' + accountId}, 0))`.execute(trx)
      const resolution = await resolveHandle(trx, handle, {forAccountId: accountId, allowOwnReclaim: true, now: this.clock()})
      const existing = await trx
        .selectFrom('greenfield_handle_watchlist')
        .select('created_at')
        .where('account_id', '=', accountId)
        .where('handle', '=', handle)
        .executeTakeFirst()
      if (existing) return {...this.present(resolution, true), addedAt: existing.created_at.toISOString()}
      if (resolution.status === 'blocked') throw domainError('FORBIDDEN', 'This handle is not allowed')
      if (resolution.isCurrent) throw domainError('CONFLICT', 'That is already your handle')
      const count = await trx
        .selectFrom('greenfield_handle_watchlist')
        .select(sql<number>`count(*)::int`.as('count'))
        .where('account_id', '=', accountId)
        .executeTakeFirst()
      if ((count?.count ?? 0) >= HANDLE_WATCHLIST_CAP) {
        // Pinned code (native #605): WATCHLIST_FULL, not a bare
        // CONFLICT the client cannot tell from any other refusal.
        throw domainError('WATCHLIST_FULL', `You can watch at most ${HANDLE_WATCHLIST_CAP} handles`, {
          details: {cap: HANDLE_WATCHLIST_CAP},
        })
      }
      const now = this.clock()
      await trx.insertInto('greenfield_handle_watchlist').values({account_id: accountId, handle, created_at: now}).execute()
      return {...this.present(resolution, true), addedAt: now.toISOString()}
    })
  }

  async unwatch(accountId: string, raw: string): Promise<{handle: string; watching: false}> {
    const handle = canonicalHandle(raw)
    await this.db
      .deleteFrom('greenfield_handle_watchlist')
      .where('account_id', '=', accountId)
      .where('handle', '=', handle)
      .execute()
    return {handle, watching: false}
  }
}
