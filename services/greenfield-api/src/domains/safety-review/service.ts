import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'

/**
 * Identity Safety Review (find 471).
 *
 * Everything listed or revoked here is a row in a table the runtime
 * already enforces, scoped to the calling account:
 *  - module record shares (greenfield_module_record_shares, checked on
 *    every shared-record read),
 *  - module permissions (the LATEST greenfield_module_permission_reviews
 *    row is what runtime-access grants from, so the reset writes a newer
 *    empty review rather than flipping a state table nothing reads),
 *  - connector connections, their scopes/permissions and the encrypted
 *    credentials themselves (deleted, not just flagged),
 *  - finance invoice share links, Gubic activity sharing, intelligence
 *    autonomy grants, and every other session with its token family.
 *
 * Honest limits, also returned to the client: this schema has no
 * live-location sharing, identity-card link or personal API-key table, so
 * none is listed or claimed reset. Sharing grants are held by the account
 * behind the primary identity; Page/Company identities have no separate
 * installs, connections or sessions in the current model, and the route
 * refuses an acting-identity header naming another identity instead of
 * silently resetting the primary one. Quick Exit is a client surface and
 * is not implemented here; nothing in this service pretends otherwise.
 */

export const SAFETY_LIMITS = [
  'People you shared with may notice that access stopped.',
  'Screenshots, downloads and copies someone already made cannot be taken back.',
  'Messages already delivered stay delivered.',
  'Public posts and your public identity are not sharing grants and do not change.',
  'Modules stay installed with their data, but with no permissions until you review them again, so some will stop working until then.',
  'Connector credentials stored in Modula are deleted; the other service may still list Modula until you revoke it there too.',
  'This device stays signed in. Every other session is signed out.',
  'Every push registration for the account is disabled, including this device: push is not bound to a session, so this device must re-register for notifications after an emergency reset.',
] as const

export const SAFETY_NOT_PRESENT = [
  'Modula has no live-location sharing to stop.',
  'Modula has no identity-card share links to revoke.',
  'Modula has no personal API keys to invalidate.',
] as const

type Db = ModulaDb
const iso = (value: unknown): string | null =>
  value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : null

function validationError(message: string): Error {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

export class SafetyReviewService {
  constructor(private readonly db: Db) {}

  async review(accountId: string, currentSessionId: string) {
    const shares = await sql<any>`
      SELECT s.share_id, s.module_id, s.record_type, s.record_id, s.permission,
             s.expires_at, s.created_at, p.handle, p.display_name
      FROM greenfield_module_record_shares s
      LEFT JOIN LATERAL (
        SELECT p.handle, p.display_name FROM actors a
        JOIN profiles p ON p.actor_id = a.id AND p.deleted_at IS NULL
        WHERE a.account_id = s.recipient_account_id AND a.deleted_at IS NULL
        ORDER BY a.created_at ASC LIMIT 1
      ) p ON TRUE
      WHERE s.owner_account_id = ${accountId} AND s.revoked_at IS NULL
        AND (s.expires_at IS NULL OR s.expires_at > NOW())
      ORDER BY s.created_at DESC, s.share_id`.execute(this.db)
    const modules = await this.moduleGrants(this.db, accountId)
    const connections = await sql<any>`
      SELECT connection_id, provider_id, display_name, state, connected_at, last_used_at
      FROM greenfield_connections
      WHERE account_id = ${accountId} AND revoked_at IS NULL
        AND state NOT IN ('revoked','disconnected')
      ORDER BY created_at DESC, connection_id`.execute(this.db)
    const invoiceShares = await sql<any>`
      SELECT share_id, invoice_id, expires_at, last_viewed_at, created_at
      FROM greenfield_finance_invoice_shares
      WHERE account_id = ${accountId} AND revoked_at IS NULL AND expires_at > NOW()
      ORDER BY created_at DESC, share_id`.execute(this.db)
    const grants = await sql<any>`
      SELECT grant_id, capabilities, max_tier, max_steps, expires_at, created_at
      FROM intelligence_autonomy_grants
      WHERE owner_account_id = ${accountId} AND revoked_at IS NULL AND expires_at > NOW()
      ORDER BY created_at DESC, grant_id`.execute(this.db)
    const gubic = await sql<any>`
      SELECT share_recently_played, share_achievements FROM greenfield_gubic_activity_sharing
      WHERE account_id = ${accountId}`.execute(this.db)
    const sessions = await sql<any>`
      SELECT session_id, created_at, last_seen_at, client_name, platform
      FROM greenfield_sessions
      WHERE account_id = ${accountId} AND status = 'active' AND expires_at > NOW()
      ORDER BY last_seen_at DESC, session_id`.execute(this.db)
    return {
      people: shares.rows.map(row => ({
        kind: 'record_share', id: row.share_id, moduleId: row.module_id,
        recordType: row.record_type, recordId: row.record_id, permission: row.permission,
        recipientHandle: row.handle ?? null, recipientDisplayName: row.display_name ?? null,
        expiresAt: iso(row.expires_at), createdAt: iso(row.created_at),
      })),
      modules: modules.map(row => ({
        kind: 'module_grant', id: row.installation_id, moduleId: row.module_id,
        status: row.status, grantedPermissions: row.granted_permissions,
      })),
      information: {
        connections: connections.rows.map(row => ({
          kind: 'connection', id: row.connection_id, providerId: row.provider_id,
          displayName: row.display_name, state: row.state,
          connectedAt: iso(row.connected_at), lastUsedAt: iso(row.last_used_at),
        })),
        invoiceShares: invoiceShares.rows.map(row => ({
          kind: 'invoice_share', id: row.share_id, invoiceId: row.invoice_id,
          expiresAt: iso(row.expires_at), lastViewedAt: iso(row.last_viewed_at),
        })),
        autonomyGrants: grants.rows.map(row => ({
          kind: 'autonomy_grant', id: row.grant_id, capabilities: row.capabilities,
          maxTier: row.max_tier, maxSteps: row.max_steps, expiresAt: iso(row.expires_at),
        })),
        gubicActivitySharing: {
          kind: 'gubic_activity', id: 'gubic',
          shareRecentlyPlayed: Boolean(gubic.rows[0]?.share_recently_played),
          shareAchievements: Boolean(gubic.rows[0]?.share_achievements),
        },
      },
      sessions: sessions.rows.map(row => ({
        kind: 'session', id: row.session_id, current: row.session_id === currentSessionId,
        clientName: row.client_name ?? null, platform: row.platform ?? null,
        createdAt: iso(row.created_at), lastSeenAt: iso(row.last_seen_at),
      })),
      limits: [...SAFETY_LIMITS],
      notPresent: [...SAFETY_NOT_PRESENT],
    }
  }

  /** Stop sharing now: one transaction, then a durable receipt. */
  async emergencyReset(accountId: string, actorId: string, currentSessionId: string) {
    return this.db.transaction().execute(async trx => {
      const now = new Date()
      const shares = await sql<any>`
        UPDATE greenfield_module_record_shares SET revoked_at = ${now}, updated_at = ${now}
        WHERE owner_account_id = ${accountId} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ${now}) RETURNING share_id`.execute(trx)
      const moduleGrants = await this.revokeModuleGrants(trx, accountId)
      const connections = await this.revokeConnections(trx, accountId, now)
      const invoiceShares = await sql<any>`
        UPDATE greenfield_finance_invoice_shares SET revoked_at = ${now}
        WHERE account_id = ${accountId} AND revoked_at IS NULL AND expires_at > ${now} RETURNING share_id`.execute(trx)
      const grants = await sql<any>`
        UPDATE intelligence_autonomy_grants SET revoked_at = ${now}
        WHERE owner_account_id = ${accountId} AND revoked_at IS NULL AND expires_at > ${now} RETURNING grant_id`.execute(trx)
      const gubic = await sql<any>`
        UPDATE greenfield_gubic_activity_sharing
        SET share_recently_played = FALSE, share_achievements = FALSE, updated_at = ${now}
        WHERE account_id = ${accountId} AND (share_recently_played OR share_achievements)
        RETURNING account_id`.execute(trx)
      const sessions = await this.revokeOtherSessions(trx, accountId, currentSessionId, now)
      const pushRegistrations = await this.disablePushRegistrations(trx, accountId, now)
      const stopped = {
        recordShares: shares.rows.length,
        moduleGrants,
        connections: connections.connections,
        connectorCredentialsDeleted: connections.credentialsDeleted,
        pushRegistrations,
        invoiceShares: invoiceShares.rows.length,
        autonomyGrants: grants.rows.length,
        gubicActivitySharing: gubic.rows.length > 0,
        otherSessions: sessions,
      }
      return this.receipt(trx, accountId, actorId, 'emergency_reset', stopped)
    })
  }

  /** Selective review: revoke exactly one listed item, own account only. */
  async revokeOne(accountId: string, actorId: string, currentSessionId: string, input: {kind?: unknown; id?: unknown}) {
    const kind = typeof input.kind === 'string' ? input.kind : ''
    const id = typeof input.id === 'string' ? input.id : ''
    if (!id) throw validationError('id is required')
    return this.db.transaction().execute(async trx => {
      const now = new Date()
      let stopped = 0
      if (kind === 'record_share') {
        stopped = (await sql<any>`UPDATE greenfield_module_record_shares SET revoked_at = ${now}, updated_at = ${now}
          WHERE owner_account_id = ${accountId} AND share_id = ${id} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ${now}) RETURNING share_id`.execute(trx)).rows.length
      } else if (kind === 'module_grant') {
        stopped = await this.revokeModuleGrants(trx, accountId, id)
      } else if (kind === 'connection') {
        stopped = (await this.revokeConnections(trx, accountId, now, id)).connections
      } else if (kind === 'invoice_share') {
        stopped = (await sql<any>`UPDATE greenfield_finance_invoice_shares SET revoked_at = ${now}
          WHERE account_id = ${accountId} AND share_id = ${id} AND revoked_at IS NULL AND expires_at > ${now} RETURNING share_id`.execute(trx)).rows.length
      } else if (kind === 'autonomy_grant') {
        stopped = (await sql<any>`UPDATE intelligence_autonomy_grants SET revoked_at = ${now}
          WHERE owner_account_id = ${accountId} AND grant_id = ${id} AND revoked_at IS NULL AND expires_at > ${now} RETURNING grant_id`.execute(trx)).rows.length
      } else if (kind === 'gubic_activity') {
        stopped = (await sql<any>`UPDATE greenfield_gubic_activity_sharing
          SET share_recently_played = FALSE, share_achievements = FALSE, updated_at = ${now}
          WHERE account_id = ${accountId} AND (share_recently_played OR share_achievements) RETURNING account_id`.execute(trx)).rows.length
      } else if (kind === 'session') {
        if (id === currentSessionId) throw validationError('This is the device you are using. Sign out normally to end it.')
        stopped = await this.revokeOtherSessions(trx, accountId, currentSessionId, now, id)
      } else {
        throw validationError('kind must be record_share, module_grant, connection, invoice_share, autonomy_grant, gubic_activity or session')
      }
      if (!stopped) return null
      return this.receipt(trx, accountId, actorId, 'selective_revoke', {[kind]: stopped})
    })
  }

  async receipts(accountId: string) {
    const rows = await sql<any>`
      SELECT id, kind, stopped, remains, created_at FROM safety_review_receipts
      WHERE account_id = ${accountId} ORDER BY created_at DESC, id LIMIT 50`.execute(this.db)
    return rows.rows.map(row => ({id: row.id, kind: row.kind, stopped: row.stopped, remains: row.remains, createdAt: iso(row.created_at)}))
  }

  private async moduleGrants(db: any, accountId: string, installationId?: string) {
    const rows = await sql<any>`
      SELECT i.installation_id, i.status, r.module_id, r.release_id,
             rev.granted_permissions, rev.reviewed_at
      FROM greenfield_extension_installations i
      JOIN greenfield_module_releases r ON r.extension_version_id = i.extension_version_id
      JOIN LATERAL (
        SELECT granted_permissions, reviewed_at FROM greenfield_module_permission_reviews
        WHERE account_id = i.account_id AND installation_id = i.installation_id AND release_id = r.release_id
        ORDER BY reviewed_at DESC, review_id DESC LIMIT 1
      ) rev ON TRUE
      WHERE i.account_id = ${accountId}
        AND i.status NOT IN ('removed','uninstalled','notInstalled')
        AND jsonb_array_length(rev.granted_permissions) > 0
        AND (${installationId ?? null}::text IS NULL OR i.installation_id = ${installationId ?? null})
      ORDER BY r.module_id, i.installation_id`.execute(db)
    return rows.rows
  }

  private async revokeModuleGrants(trx: any, accountId: string, installationId?: string): Promise<number> {
    const grants = await this.moduleGrants(trx, accountId, installationId)
    for (const grant of grants) {
      // runtime-access takes the latest review by reviewed_at, then
      // review_id: stamp strictly after the review being replaced so a
      // same-instant tie can never keep the old grant alive.
      const reviewedAt = new Date(Math.max(Date.now(), new Date(grant.reviewed_at).getTime() + 1))
      await sql`
        INSERT INTO greenfield_module_permission_reviews
          (review_id, installation_id, release_id, account_id, granted_permissions,
           denied_permissions, high_risk_increase, idempotency_key, reviewed_at)
        VALUES (${randomUUID()}, ${grant.installation_id}, ${grant.release_id}, ${accountId},
                '[]'::jsonb, ${JSON.stringify(grant.granted_permissions)}::jsonb, FALSE,
                ${`safety-review:${randomUUID()}`}, ${reviewedAt})`.execute(trx)
    }
    return grants.length
  }

  private async revokeConnections(trx: any, accountId: string, now: Date, connectionId?: string) {
    const rows = await sql<any>`
      UPDATE greenfield_connections
      SET state = 'revoked', enabled = FALSE, revoked_at = ${now}, updated_at = ${now}
      WHERE account_id = ${accountId} AND revoked_at IS NULL
        AND state NOT IN ('revoked','disconnected')
        AND (${connectionId ?? null}::text IS NULL OR connection_id = ${connectionId ?? null})
      RETURNING connection_id`.execute(trx)
    // Emergency reset (no id): stored credentials are deleted for EVERY
    // connection the account owns, disconnected and previously revoked rows
    // included -- the receipt wording promises deletion, so no encrypted
    // credential may survive because its connection was already inactive.
    // A selective revoke stays scoped to the one connection it stopped.
    const targets = connectionId
      ? rows.rows.map((row: any) => row.connection_id)
      : (await sql<any>`SELECT connection_id FROM greenfield_connections WHERE account_id = ${accountId}`.execute(trx))
          .rows.map((row: any) => row.connection_id)
    let credentialsDeleted = 0
    for (const id of targets) {
      credentialsDeleted += (await sql<any>`DELETE FROM greenfield_connection_credentials
        WHERE connection_id = ${id} RETURNING credential_id`.execute(trx)).rows.length
      await sql`UPDATE greenfield_connection_scopes SET revoked_at = ${now}
        WHERE connection_id = ${id} AND revoked_at IS NULL`.execute(trx)
      await sql`UPDATE greenfield_connection_permissions SET state = 'revoked', revoked_at = ${now}, updated_at = ${now}
        WHERE connection_id = ${id} AND state = 'granted'`.execute(trx)
    }
    return {connections: rows.rows.length, credentialsDeleted}
  }

  /**
   * Push registrations are not bound to a session and the worker dispatches
   * to every enabled token/subscription, so an emergency reset disables ALL
   * of them for the account -- device, web and VoIP -- or a revoked device
   * would keep receiving content. The current device re-registers through
   * the ordinary authenticated registration routes (which clear disabled_at
   * on the same token/endpoint); the receipt and limits say so explicitly.
   */
  private async disablePushRegistrations(trx: any, accountId: string, now: Date) {
    const device = await sql<any>`UPDATE push_device_tokens
      SET disabled_at = ${now}, disabled_reason = 'safety_review_emergency_reset', updated_at = ${now}
      WHERE account_id = ${accountId} AND disabled_at IS NULL RETURNING id`.execute(trx)
    const web = await sql<any>`UPDATE web_push_subscriptions
      SET disabled_at = ${now}, disabled_reason = 'safety_review_emergency_reset', updated_at = ${now}
      WHERE account_id = ${accountId} AND disabled_at IS NULL RETURNING id`.execute(trx)
    const voip = await sql<any>`UPDATE greenfield_call_push_tokens
      SET disabled_at = ${now}, disabled_reason = 'safety_review_emergency_reset', updated_at = ${now}
      WHERE account_id = ${accountId} AND disabled_at IS NULL RETURNING registration_id`.execute(trx)
    return {
      deviceTokens: device.rows.length,
      webSubscriptions: web.rows.length,
      voipTokens: voip.rows.length,
      currentDeviceMustReRegister: true,
    }
  }

  private async revokeOtherSessions(trx: any, accountId: string, currentSessionId: string, now: Date, sessionId?: string): Promise<number> {
    const rows = await sql<any>`
      SELECT session_id, family_id FROM greenfield_sessions
      WHERE account_id = ${accountId} AND status = 'active' AND session_id <> ${currentSessionId}
        AND (${sessionId ?? null}::text IS NULL OR session_id = ${sessionId ?? null})`.execute(trx)
    for (const row of rows.rows) {
      await sql`UPDATE greenfield_session_tokens SET revoked_at = ${now} WHERE family_id = ${row.family_id}`.execute(trx)
      await sql`UPDATE greenfield_sessions SET status = 'revoked', revoked_at = ${now} WHERE family_id = ${row.family_id}`.execute(trx)
      await sql`INSERT INTO greenfield_session_events (event_id, session_id, account_id, event_type, metadata, created_at)
        VALUES (${randomUUID()}, ${row.session_id}, ${accountId}, 'session.revokedBySafetyReview', '{}'::jsonb, ${now})`.execute(trx)
    }
    return rows.rows.length
  }

  private async receipt(trx: any, accountId: string, actorId: string, kind: string, stopped: Record<string, unknown>) {
    const remains = [...SAFETY_LIMITS, ...SAFETY_NOT_PRESENT]
    const id = randomUUID()
    const rows = await sql<any>`
      INSERT INTO safety_review_receipts (id, account_id, actor_id, kind, stopped, remains)
      VALUES (${id}, ${accountId}, ${actorId}, ${kind}, ${JSON.stringify(stopped)}::jsonb, ${JSON.stringify(remains)}::jsonb)
      RETURNING id, kind, stopped, remains, created_at`.execute(trx)
    const row = rows.rows[0]
    return {id: row.id, kind: row.kind, stopped: row.stopped, remains: row.remains, createdAt: iso(row.created_at)}
  }
}
