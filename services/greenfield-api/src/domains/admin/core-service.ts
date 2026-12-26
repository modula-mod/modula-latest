import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {AuditRepository} from '../audit/repository.js'

export interface AdminViewer {
  accountId: string
  actorId: string
  handle: string
}

function validation(message: string): Error {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}
function notFound(message: string): Error {
  return Object.assign(new Error(message), {code: 'NOT_FOUND'})
}
function conflict(message: string): Error {
  return Object.assign(new Error(message), {code: 'CONFLICT'})
}

const ACCOUNT_STATUSES = ['pendingVerification', 'active', 'suspended', 'deactivated', 'deleted'] as const
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number]

function pageParams(limit?: number, offset?: number): {limit: number; offset: number} {
  const boundedLimit = Math.min(Math.max(1, Math.floor(limit ?? 50) || 50), 100)
  const boundedOffset = Math.max(0, Math.floor(offset ?? 0) || 0)
  return {limit: boundedLimit, offset: boundedOffset}
}

async function countBy(db: ModulaDb, query: string): Promise<Record<string, number>> {
  const result = await sql<{key: string; count: number}>`${sql.raw(query)}`.execute(db)
  const out: Record<string, number> = {}
  for (const row of result.rows) out[row.key] = Number(row.count)
  return out
}

export class AdminCoreService {
  constructor(private readonly db: ModulaDb) {}

  async overview(viewer: AdminViewer) {
    const accountsByStatus = await countBy(this.db, `SELECT status AS key, count(*)::int AS count FROM greenfield_accounts GROUP BY status`)
    const accountsTotal = Object.values(accountsByStatus).reduce((a, b) => a + b, 0)
    const postsByDeleted = await countBy(this.db, `SELECT CASE WHEN deleted_at IS NULL THEN 'live' ELSE 'deleted' END AS key, count(*)::int AS count FROM posts GROUP BY 1`)
    const commentsByDeleted = await countBy(this.db, `SELECT CASE WHEN deleted_at IS NULL THEN 'live' ELSE 'deleted' END AS key, count(*)::int AS count FROM greenfield_comments GROUP BY 1`)
    const storiesByDeleted = await countBy(this.db, `SELECT CASE WHEN deleted_at IS NULL THEN 'live' ELSE 'deleted' END AS key, count(*)::int AS count FROM greenfield_story_items GROUP BY 1`)
    const channelsByDeleted = await countBy(this.db, `SELECT CASE WHEN deleted_at IS NULL THEN 'live' ELSE 'deleted' END AS key, count(*)::int AS count FROM greenfield_broadcast_channels GROUP BY 1`)
    const communitiesByDeleted = await countBy(this.db, `SELECT CASE WHEN deleted_at IS NULL THEN 'live' ELSE 'deleted' END AS key, count(*)::int AS count FROM greenfield_communities GROUP BY 1`)
    const extensionsByStatus = await countBy(this.db, `SELECT status AS key, count(*)::int AS count FROM greenfield_extensions GROUP BY status`)
    const releasesByState = await countBy(this.db, `SELECT release_state AS key, count(*)::int AS count FROM greenfield_module_releases GROUP BY release_state`)
    const reportsByStatus = await countBy(this.db, `SELECT status AS key, count(*)::int AS count FROM reports GROUP BY status`)
    const signups = await sql<{day: string; count: number}>`
      SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, count(*)::int AS count
      FROM greenfield_accounts
      WHERE created_at >= date_trunc('day', now()) - interval '29 days'
      GROUP BY 1 ORDER BY 1 ASC
    `.execute(this.db)
    const sum = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + b, 0)
    return {
      viewer,
      accounts: {total: accountsTotal, byStatus: accountsByStatus},
      posts: {total: sum(postsByDeleted), live: postsByDeleted['live'] ?? 0, deleted: postsByDeleted['deleted'] ?? 0},
      comments: {total: sum(commentsByDeleted), live: commentsByDeleted['live'] ?? 0, deleted: commentsByDeleted['deleted'] ?? 0},
      storyItems: {total: sum(storiesByDeleted), live: storiesByDeleted['live'] ?? 0, deleted: storiesByDeleted['deleted'] ?? 0},
      channels: {total: sum(channelsByDeleted), live: channelsByDeleted['live'] ?? 0, deleted: channelsByDeleted['deleted'] ?? 0},
      communities: {total: sum(communitiesByDeleted), live: communitiesByDeleted['live'] ?? 0, deleted: communitiesByDeleted['deleted'] ?? 0},
      extensions: {total: sum(extensionsByStatus), byStatus: extensionsByStatus},
      moduleReleases: {total: sum(releasesByState), byState: releasesByState},
      reports: {total: sum(reportsByStatus), byStatus: reportsByStatus, open: reportsByStatus['open'] ?? 0},
      signupsPerDayLast30Days: signups.rows.map(r => ({day: r.day, count: Number(r.count)})),
    }
  }

  async listAudit(input: {limit?: number; offset?: number}) {
    const {limit, offset} = pageParams(input.limit, input.offset)
    const totalRow = await sql<{count: number}>`SELECT count(*)::int AS count FROM audit_events WHERE event_type LIKE 'admin.%'`.execute(this.db)
    const rows = await this.db
      .selectFrom('audit_events')
      .selectAll()
      .where('event_type', 'like', 'admin.%')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit)
      .offset(offset)
      .execute()
    return {
      events: rows.map(r => ({
        id: r.id,
        eventType: r.event_type,
        accountId: r.account_id,
        actorId: r.actor_id,
        action: r.action,
        resourceType: r.resource_type,
        resourceId: r.resource_id,
        result: r.result,
        requestId: r.request_id,
        metadata: r.metadata,
        createdAt: r.created_at.toISOString(),
      })),
      total: Number(totalRow.rows[0]?.count ?? 0),
      limit,
      offset,
    }
  }

  async listUsers(input: {search?: string; status?: string; limit?: number; offset?: number}) {
    const {limit, offset} = pageParams(input.limit, input.offset)
    if (input.status !== undefined && !(ACCOUNT_STATUSES as readonly string[]).includes(input.status)) {
      throw validation(`status must be one of: ${ACCOUNT_STATUSES.join(', ')}`)
    }
    const search = input.search?.trim() ?? ''
    let base = this.db.selectFrom('greenfield_accounts')
    if (input.status) base = base.where('status', '=', input.status as AccountStatus)
    if (search) {
      const pattern = `%${search}%`
      base = base.where(eb => eb.or([eb('account_id', '=', search), eb(sql`primary_handle`, 'ilike', pattern)]))
    }
    const totalRow = await base.select(sql<number>`count(*)::int`.as('count')).executeTakeFirst()
    const accounts = await base
      .select(['account_id', 'primary_handle', 'status', 'created_at', 'updated_at'])
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset(offset)
      .execute()
    const users = []
    for (const account of accounts) {
      const primary = await this.primaryActor(account.account_id)
      users.push({
        accountId: account.account_id,
        handle: account.primary_handle,
        status: account.status,
        createdAt: account.created_at.toISOString(),
        updatedAt: account.updated_at.toISOString(),
        actor: primary ? {actorId: primary.actorId, profileId: primary.profileId, displayName: primary.displayName, handle: primary.handle} : null,
      })
    }
    return {users, total: Number(totalRow?.count ?? 0), limit, offset}
  }

  private async primaryActor(accountId: string) {
    return this.db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['actors.id as actorId', 'profiles.id as profileId', 'profiles.handle as handle', 'profiles.display_name as displayName'])
      .where('actors.account_id', '=', accountId)
      .where('actors.deleted_at', 'is', null)
      .where('profiles.deleted_at', 'is', null)
      .orderBy('actors.created_at', 'asc')
      .executeTakeFirst()
  }

  async getUser(accountId: string) {
    const account = await this.db.selectFrom('greenfield_accounts').selectAll().where('account_id', '=', accountId).executeTakeFirst()
    if (!account) throw notFound('Account not found')
    const actorRows = await this.db
      .selectFrom('actors')
      .leftJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select([
        'actors.id as actorId',
        'actors.kind as actorKind',
        'actors.created_at as actorCreatedAt',
        'actors.deleted_at as actorDeletedAt',
        'profiles.id as profileId',
        'profiles.handle as profileHandle',
        'profiles.display_name as displayName',
        'profiles.bio as bio',
        'profiles.visibility as visibility',
      ])
      .where('actors.account_id', '=', accountId)
      .orderBy('actors.created_at', 'asc')
      .execute()
    const verification = await this.db
      .selectFrom('greenfield_verification_statuses')
      .selectAll()
      .where('account_id', '=', accountId)
      .executeTakeFirst()
      .catch(() => undefined)
    return {
      account: {
        accountId: account.account_id,
        handle: account.primary_handle,
        status: account.status,
        isTestAccount: account.is_test_account,
        createdAt: account.created_at.toISOString(),
        updatedAt: account.updated_at.toISOString(),
      },
      actors: actorRows.map(r => ({
        actorId: r.actorId,
        kind: r.actorKind,
        createdAt: r.actorCreatedAt.toISOString(),
        deletedAt: r.actorDeletedAt ? r.actorDeletedAt.toISOString() : null,
        profile: r.profileId
          ? {profileId: r.profileId, handle: r.profileHandle, displayName: r.displayName, bio: r.bio, visibility: r.visibility}
          : null,
      })),
      profile: actorRows.find(r => r.profileId)
        ? (() => {
            const r = actorRows.find(x => x.profileId)!
            return {profileId: r.profileId, handle: r.profileHandle, displayName: r.displayName, bio: r.bio, visibility: r.visibility}
          })()
        : null,
      verification: verification
        ? {
            state: verification.state,
            verificationType: verification.verification_type,
            effectiveAt: verification.effective_at.toISOString(),
            reverificationDueAt: verification.reverification_due_at ? verification.reverification_due_at.toISOString() : null,
            updatedAt: verification.updated_at.toISOString(),
          }
        : null,
    }
  }

  async suspend(admin: AdminViewer, accountId: string, adminHandles: string[], requestId?: string) {
    return this.transition(admin, accountId, adminHandles, 'suspend', requestId)
  }

  async unsuspend(admin: AdminViewer, accountId: string, adminHandles: string[], requestId?: string) {
    return this.transition(admin, accountId, adminHandles, 'unsuspend', requestId)
  }

  private async transition(admin: AdminViewer, accountId: string, adminHandles: string[], action: 'suspend' | 'unsuspend', requestId?: string) {
    const account = await this.db.selectFrom('greenfield_accounts').selectAll().where('account_id', '=', accountId).executeTakeFirst()
    if (!account) throw notFound('Account not found')
    if (action === 'suspend' && adminHandles.includes(account.primary_handle.toLowerCase())) {
      throw conflict('Cannot suspend an allowlisted admin account')
    }
    const expectedFrom: AccountStatus = action === 'suspend' ? 'active' : 'suspended'
    const target: AccountStatus = action === 'suspend' ? 'suspended' : 'active'
    if (account.status !== expectedFrom) {
      throw conflict(`Cannot ${action} an account in status '${account.status}'; only '${expectedFrom}' accounts can be ${action === 'suspend' ? 'suspended' : 'unsuspended'}`)
    }
    await this.db
      .updateTable('greenfield_accounts')
      .set({status: target, updated_at: new Date()})
      .where('account_id', '=', accountId)
      .execute()
    await new AuditRepository(this.db).append(
      action === 'suspend' ? 'admin.users.suspend' : 'admin.users.unsuspend',
      {previousStatus: account.status, newStatus: target, targetHandle: account.primary_handle},
      {type: 'account', id: accountId, actorId: admin.actorId},
      {accountId: admin.accountId, requestId: requestId ?? null},
    )
    return {
      accountId,
      handle: account.primary_handle,
      previousStatus: account.status,
      status: target,
      note: action === 'suspend' ? 'Suspension blocks new sign-ins; already-live sessions are not force-killed.' : 'Account can sign in again.',
    }
  }
}
