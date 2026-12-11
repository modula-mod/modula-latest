import {createHash} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../database/client.js'
import {
  canonicalHandle,
  handleChangeNextAllowedAt,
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
 * keyed by account and by a hash of the IP, never the handle.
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

  /** The caller's own line for the screen: current handle, and their cooldown only. */
  async me(accountId: string): Promise<{handle: string; nextChangeAt: string | null}> {
    const account = await this.db
      .selectFrom('greenfield_accounts')
      .select('primary_handle')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!account) throw domainError('NOT_FOUND', 'Account not found')
    const next = await handleChangeNextAllowedAt(this.db, accountId, this.clock())
    return {handle: account.primary_handle, nextChangeAt: next?.toISOString() ?? null}
  }

  /**
   * Exact-handle check. Invalid input is an answer (200, status
   * invalid), not an error; the route schema rejects only non-string /
   * oversized bodies. Every check spends rate budget, valid or not —
   * the limiter is what makes enumeration slow, and exempting invalid
   * strings would not change that, only complicate it.
   */
  async check(accountId: string, raw: string, ip: string | null): Promise<HandleCheckResult & {me: {handle: string; nextChangeAt: string | null}}> {
    await this.enforceCheckLimits(accountId, ip)
    const resolution = await resolveHandle(this.db, raw, {forAccountId: accountId, allowOwnReclaim: true, now: this.clock()})
    const watched = await this.db
      .selectFrom('greenfield_handle_watchlist')
      .select('handle')
      .where('account_id', '=', accountId)
      .where('handle', '=', resolution.handle)
      .executeTakeFirst()
    return {...this.present(resolution, Boolean(watched)), me: await this.me(accountId)}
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
    return {items, cap: HANDLE_WATCHLIST_CAP, me: await this.me(accountId)}
  }

  async watch(accountId: string, raw: string): Promise<HandleCheckResult & {addedAt: string}> {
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
        throw domainError('CONFLICT', `You can watch at most ${HANDLE_WATCHLIST_CAP} handles`, {
          details: {reason: 'watchlist_cap_reached', cap: HANDLE_WATCHLIST_CAP},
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
