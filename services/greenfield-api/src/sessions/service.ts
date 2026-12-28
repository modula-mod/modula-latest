import {createHash, randomBytes} from 'node:crypto'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import type {AuthenticationStrength} from '../database/types.js'
import {uuidv7} from '../lib/uuidv7.js'

export type IssuedSessionTokens = {
  accessToken: string
  refreshToken: string
  sessionId: string
  accessExpiresAt: Date
  refreshExpiresAt: Date
}

export type SessionIssueContext = {
  userAgent?: string
  ipHash?: string
  authenticationMethodId?: string | null
  authenticationStrength?: AuthenticationStrength
  recentAuthenticationAt?: Date | null
  clientName?: string | null
  platform?: string | null
}

export type ResolvedGreenfieldAccess = {
  accountId: string
  sessionId: string
  recentAuthenticationAt: Date | null
  authenticationStrength: AuthenticationStrength
  authenticationMethodId: string | null
}

/**
 * A web cookie session is identified by the platform/client the web routes
 * stamp at issuance -- no new column, no migration. The pair matters: an
 * older client that merely said platform 'web' keeps the JSON flow it was
 * issued under, while a session issued into a HttpOnly cookie can only ever
 * refresh through that cookie (no downgrade to a JSON refresh token).
 */
export const WEB_COOKIE_SESSION_PLATFORM = 'web'
export const WEB_COOKIE_SESSION_CLIENT = 'modula-web'
/**
 * Absolute cap on a web cookie session, from creation, however often it
 * refreshes. The JSON flow slides (every refresh is a fresh TTL); a browser
 * cookie must not renew forever, so web re-authenticates at least this
 * often. Andrei's duration to change; 30 days is the recommended default
 * and never extends the configured refresh TTL.
 */
export const WEB_SESSION_ABSOLUTE_DAYS = 30

export function isWebCookieSession(platform: string | null | undefined, clientName: string | null | undefined): boolean {
  return platform === WEB_COOKIE_SESSION_PLATFORM && clientName === WEB_COOKIE_SESSION_CLIENT
}

/** Which transport a refresh credential arrived on. Sessions are bound to theirs. */
export type SessionRefreshChannel = 'json' | 'web-cookie'

/**
 * Opaque access + refresh tokens. Only SHA-256 hashes (optionally peppered) are stored.
 * Refresh tokens are single-use; reuse revokes the entire token family.
 */
export class GreenfieldSessionService {
  constructor(
    private readonly db: ModulaDb,
    private readonly config: AppConfig,
  ) {}

  private hash(token: string): string {
    return createHash('sha256').update(`${this.config.sessionPepper ?? ''}:${token}`).digest('hex')
  }

  async issue(accountId: string, context: SessionIssueContext = {}): Promise<IssuedSessionTokens> {
    const accessToken = randomBytes(32).toString('base64url')
    const refreshToken = randomBytes(48).toString('base64url')
    const now = new Date()
    const sessionId = uuidv7()
    const familyId = uuidv7()
    const accessExpiresAt = new Date(now.getTime() + this.config.accessTokenTtlMinutes * 60_000)
    // A web cookie session never outlives its absolute cap, even when the
    // configured refresh TTL is longer.
    const refreshTtlDays = isWebCookieSession(context.platform, context.clientName)
      ? Math.min(this.config.refreshTokenTtlDays, WEB_SESSION_ABSOLUTE_DAYS)
      : this.config.refreshTokenTtlDays
    const refreshExpiresAt = new Date(now.getTime() + refreshTtlDays * 86_400_000)

    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('greenfield_sessions')
        .values({
          session_id: sessionId,
          account_id: accountId,
          status: 'active',
          family_id: familyId,
          created_at: now,
          expires_at: refreshExpiresAt,
          revoked_at: null,
          last_seen_at: now,
          user_agent: context.userAgent ?? null,
          ip_hash: context.ipHash ?? null,
          recent_authentication_at: context.recentAuthenticationAt ?? now,
          authentication_strength: context.authenticationStrength ?? 'medium',
          authentication_method_id: context.authenticationMethodId ?? null,
          client_name: context.clientName ?? null,
          platform: context.platform ?? null,
        })
        .execute()
      await trx
        .insertInto('greenfield_session_tokens')
        .values([
          {
            token_id: uuidv7(),
            session_id: sessionId,
            kind: 'access',
            token_hash: this.hash(accessToken),
            family_id: familyId,
            expires_at: accessExpiresAt,
            rotated_at: null,
            reused_at: null,
            revoked_at: null,
            created_at: now,
          },
          {
            token_id: uuidv7(),
            session_id: sessionId,
            kind: 'refresh',
            token_hash: this.hash(refreshToken),
            family_id: familyId,
            expires_at: refreshExpiresAt,
            rotated_at: null,
            reused_at: null,
            revoked_at: null,
            created_at: now,
          },
        ])
        .execute()
      await this.insertEvent(trx, sessionId, accountId, 'session.created')
    })

    return {accessToken, refreshToken, sessionId, accessExpiresAt, refreshExpiresAt}
  }

  async refresh(
    refreshToken: string,
    options: {channel?: SessionRefreshChannel} = {},
  ): Promise<IssuedSessionTokens> {
    const now = new Date()
    const token = await this.db
      .selectFrom('greenfield_session_tokens')
      .selectAll()
      .where('token_hash', '=', this.hash(refreshToken))
      .where('kind', '=', 'refresh')
      .executeTakeFirst()

    if (!token) {
      throw Object.assign(new Error('Invalid refresh token'), {code: 'UNAUTHENTICATED'})
    }

    const session = await this.db
      .selectFrom('greenfield_sessions')
      .selectAll()
      .where('session_id', '=', token.session_id)
      .executeTakeFirstOrThrow()

    // Channel binding, before anything is consumed: a cookie session
    // presented as JSON (or a JSON/native token planted in the cookie) is
    // refused without rotating or revoking, so the legitimate transport
    // keeps working and a stolen copy gains no second surface.
    const webCookie = isWebCookieSession(session.platform, session.client_name)
    if (webCookie !== (options.channel === 'web-cookie')) {
      throw Object.assign(new Error('Invalid refresh token'), {code: 'UNAUTHENTICATED'})
    }
    // Absolute web cap: sliding renewal stops at creation + the cap, and
    // past it the family is revoked rather than left to expire quietly.
    const absoluteCap = webCookie
      ? new Date(session.created_at.getTime() + WEB_SESSION_ABSOLUTE_DAYS * 86_400_000)
      : null
    if (absoluteCap && now >= absoluteCap) {
      await this.revokeFamily(token.family_id, token.session_id, session.account_id, 'session.webAbsoluteCapReached')
      throw Object.assign(new Error('Session expired'), {code: 'UNAUTHENTICATED'})
    }
    const clamp = (date: Date) => (absoluteCap && date > absoluteCap ? absoluteCap : date)

    const accessToken = randomBytes(32).toString('base64url')
    const newRefreshToken = randomBytes(48).toString('base64url')
    const accessExpiresAt = clamp(new Date(now.getTime() + this.config.accessTokenTtlMinutes * 60_000))
    const refreshExpiresAt = clamp(new Date(now.getTime() + this.config.refreshTokenTtlDays * 86_400_000))

    // Atomic single-use rotation (#195): the presented token is claimed with a
    // conditional UPDATE that only matches while it is still current. Two
    // concurrent refreshes serialise on the row lock; the loser re-evaluates the
    // predicate after the winner commits, matches zero rows and takes the reuse
    // path below, which revokes the whole token family.
    const rotated = await this.db.transaction().execute(async trx => {
      const claimed = await trx
        .updateTable('greenfield_session_tokens')
        .set({rotated_at: now, revoked_at: now})
        .where('token_id', '=', token.token_id)
        .where('kind', '=', 'refresh')
        .where('rotated_at', 'is', null)
        .where('reused_at', 'is', null)
        .where('revoked_at', 'is', null)
        .where('expires_at', '>', now)
        .where(eb =>
          eb.exists(
            eb
              .selectFrom('greenfield_sessions')
              .select('greenfield_sessions.session_id')
              .where('greenfield_sessions.session_id', '=', token.session_id)
              .where('greenfield_sessions.status', '=', 'active'),
          ),
        )
        .returning('token_id')
        .executeTakeFirst()
      if (!claimed) return false
      // Revoke prior access tokens for this session.
      await trx
        .updateTable('greenfield_session_tokens')
        .set({revoked_at: now})
        .where('session_id', '=', token.session_id)
        .where('kind', '=', 'access')
        .where('revoked_at', 'is', null)
        .execute()
      await trx
        .insertInto('greenfield_session_tokens')
        .values([
          {
            token_id: uuidv7(),
            session_id: token.session_id,
            kind: 'access',
            token_hash: this.hash(accessToken),
            family_id: token.family_id,
            expires_at: accessExpiresAt,
            rotated_at: null,
            reused_at: null,
            revoked_at: null,
            created_at: now,
          },
          {
            token_id: uuidv7(),
            session_id: token.session_id,
            kind: 'refresh',
            token_hash: this.hash(newRefreshToken),
            family_id: token.family_id,
            expires_at: refreshExpiresAt,
            rotated_at: null,
            reused_at: null,
            revoked_at: null,
            created_at: now,
          },
        ])
        .execute()
      await trx
        .updateTable('greenfield_sessions')
        .set({last_seen_at: now, expires_at: refreshExpiresAt})
        .where('session_id', '=', token.session_id)
        .execute()
      await this.insertEvent(trx, token.session_id, session.account_id, 'session.refreshed')
      return true
    })

    if (!rotated) {
      // Presenting a rotated, reused, revoked or expired refresh token (or losing
      // a concurrent rotation race) is treated as reuse: revoke the family.
      await this.db
        .updateTable('greenfield_session_tokens')
        .set({reused_at: now})
        .where('token_id', '=', token.token_id)
        .execute()
      await this.revokeFamily(token.family_id, token.session_id, session.account_id, 'session.refreshReuseDetected')
      throw Object.assign(new Error('Refresh token reuse detected'), {code: 'UNAUTHENTICATED'})
    }

    return {
      accessToken,
      refreshToken: newRefreshToken,
      sessionId: token.session_id,
      accessExpiresAt,
      refreshExpiresAt,
    }
  }

  /**
   * Web sign-out: revoke the family a refresh cookie names, whatever state
   * that one token is in (current, rotated by another tab, or expired), so
   * sign-out never depends on a still-valid access token. Only web cookie
   * sessions match. Returns false when the cookie names nothing of ours.
   */
  async revokeByWebRefreshToken(refreshToken: string): Promise<boolean> {
    const token = await this.db
      .selectFrom('greenfield_session_tokens')
      .selectAll()
      .where('token_hash', '=', this.hash(refreshToken))
      .where('kind', '=', 'refresh')
      .executeTakeFirst()
    if (!token) return false
    const session = await this.db
      .selectFrom('greenfield_sessions')
      .selectAll()
      .where('session_id', '=', token.session_id)
      .executeTakeFirst()
    if (!session || !isWebCookieSession(session.platform, session.client_name)) return false
    await this.revokeFamily(token.family_id, token.session_id, session.account_id, 'session.revoked')
    return true
  }

  async resolveAccess(accessToken: string): Promise<ResolvedGreenfieldAccess | null> {
    if (!accessToken || accessToken.length < 16 || accessToken.length > 512) return null
    const token = await this.db
      .selectFrom('greenfield_session_tokens')
      .innerJoin('greenfield_sessions', 'greenfield_sessions.session_id', 'greenfield_session_tokens.session_id')
      .select([
        'greenfield_sessions.account_id',
        'greenfield_sessions.session_id',
        'greenfield_sessions.status',
        'greenfield_sessions.recent_authentication_at',
        'greenfield_sessions.authentication_strength',
        'greenfield_sessions.authentication_method_id',
        'greenfield_session_tokens.expires_at',
        'greenfield_session_tokens.revoked_at',
      ])
      .where('greenfield_session_tokens.token_hash', '=', this.hash(accessToken))
      .where('greenfield_session_tokens.kind', '=', 'access')
      .executeTakeFirst()

    if (!token || token.status !== 'active' || token.revoked_at || token.expires_at <= new Date()) return null
    await this.db
      .updateTable('greenfield_sessions')
      .set({last_seen_at: new Date()})
      .where('session_id', '=', token.session_id)
      .execute()
    return {
      accountId: token.account_id,
      sessionId: token.session_id,
      recentAuthenticationAt: token.recent_authentication_at,
      authenticationStrength: token.authentication_strength,
      authenticationMethodId: token.authentication_method_id,
    }
  }

  /**
   * Live sessions only: active, unrevoked and unexpired. The calling
   * session is marked current so a client never has to guess which row
   * it is (native #705 fails closed without that marker).
   */
  async listSessions(accountId: string, currentSessionId: string) {
    const rows = await this.db
      .selectFrom('greenfield_sessions')
      .select([
        'session_id',
        'account_id',
        'status',
        'created_at',
        'expires_at',
        'last_seen_at',
        'revoked_at',
        'user_agent',
        'recent_authentication_at',
        'authentication_strength',
        'authentication_method_id',
        'client_name',
        'platform',
      ])
      .where('account_id', '=', accountId)
      .where('status', '=', 'active')
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', new Date())
      .orderBy('created_at', 'desc')
      .execute()
    return rows.map(row => ({
      sessionId: row.session_id,
      accountId: row.account_id,
      status: row.status,
      createdAt: row.created_at.toISOString(),
      lastSeenAt: (row.last_seen_at ?? row.created_at).toISOString(),
      expiresAt: row.expires_at.toISOString(),
      revokedAt: row.revoked_at?.toISOString() ?? null,
      userAgent: row.user_agent ?? undefined,
      current: row.session_id === currentSessionId,
      platform: serializeSessionPlatform(row.platform),
      clientName: row.client_name ?? undefined,
    }))
  }

  async markRecentlyAuthenticated(
    sessionId: string,
    accountId: string,
    context: {
      authenticationMethodId: string
      authenticationStrength: AuthenticationStrength
    },
  ): Promise<void> {
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      const updated = await trx
        .updateTable('greenfield_sessions')
        .set({
          recent_authentication_at: now,
          authentication_strength: context.authenticationStrength,
          authentication_method_id: context.authenticationMethodId,
          last_seen_at: now,
        })
        .where('session_id', '=', sessionId)
        .where('account_id', '=', accountId)
        .where('status', '=', 'active')
        .executeTakeFirst()
      if (Number(updated.numUpdatedRows) === 0) {
        throw Object.assign(new Error('Authentication required'), {code: 'UNAUTHENTICATED'})
      }
      await this.insertEvent(trx, sessionId, accountId, 'session.stepUpCompleted')
    })
  }

  /**
   * Revokes a session. When accountId is given, only that account's session
   * matches. Returns false when no matching session exists, so callers can
   * answer a foreign session exactly like a missing one.
   */
  async revokeSession(sessionId: string, accountId?: string): Promise<boolean> {
    if (!sessionId) return false
    const row = await this.db
      .selectFrom('greenfield_sessions')
      .selectAll()
      .where('session_id', '=', sessionId)
      .$if(Boolean(accountId), qb => qb.where('account_id', '=', accountId!))
      .executeTakeFirst()
    if (!row) return false
    await this.revokeFamily(row.family_id, sessionId, row.account_id, 'session.revoked')
    return true
  }

  /**
   * Revokes every active session except the calling one. This is the
   * only bulk path a signed-in client can reach: the previous
   * revoke-all also killed the caller, so "sign out of all other
   * devices" signed this device out too.
   */
  async revokeOtherSessions(
    accountId: string,
    currentSessionId: string,
    eventType = 'session.revokedAfterPasswordChange',
  ): Promise<void> {
    const rows = await this.db
      .selectFrom('greenfield_sessions')
      .selectAll()
      .where('account_id', '=', accountId)
      .where('session_id', '!=', currentSessionId)
      .where('status', '=', 'active')
      .execute()
    for (const row of rows) {
      await this.revokeFamily(row.family_id, row.session_id, accountId, eventType)
    }
  }

  private async revokeFamily(familyId: string, sessionId: string, accountId: string, eventType: string): Promise<void> {
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_session_tokens').set({revoked_at: now}).where('family_id', '=', familyId).execute()
      await trx
        .updateTable('greenfield_sessions')
        .set({status: 'revoked', revoked_at: now})
        .where('family_id', '=', familyId)
        .execute()
      await this.insertEvent(trx, sessionId, accountId, eventType)
    })
  }

  private insertEvent(db: any, sessionId: string, accountId: string, eventType: string) {
    return db
      .insertInto('greenfield_session_events')
      .values({
        event_id: uuidv7(),
        session_id: sessionId,
        account_id: accountId,
        event_type: eventType,
        metadata: {},
        created_at: new Date(),
      })
      .execute()
  }
}

function serializeSessionPlatform(value: string | null): 'ios' | 'android' | 'web' | 'unknown' {
  if (value === 'ios' || value === 'android' || value === 'web' || value === 'unknown') return value
  return 'unknown'
}
