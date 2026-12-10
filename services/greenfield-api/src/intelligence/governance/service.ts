/**
 * Persistent objectives and autonomy grants (migration 178).
 *
 * An objective is a durable, user-owned statement missions can cite:
 * persistence and attribution only, with no scheduling, no autonomous
 * pursuit and no background execution anywhere in this service.
 *
 * An autonomy grant is a revocable budget a mission may cite, and it can
 * only narrow: exact capabilities, T0 or T1 at most, a bounded step budget
 * and a mandatory expiry. Enforcement lives in the mission path (the
 * Governor at authorisation and a fresh check at Command revalidation), so
 * this service never authorises an action by itself and a grant never makes
 * a write, a sensitive read or an unknown action autonomous. These records
 * are unrelated to signing or publication authorisation.
 *
 * Ownership first: every read and write is an owner act in v1, including
 * workspace-scoped records (creating one requires ACTIVE membership, and a
 * mission citation must match the workspace exactly). Foreign resources
 * answer 404. Events are content-free: ids, states, reason codes and a
 * hash, never objective text or capability lists.
 */
import {createHash} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {
  AutonomyGrant,
  IntelligenceListPage,
  IntelligenceObjective,
  IntelligenceObjectiveStatus,
} from '@modula/intelligence-contracts'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {
  GovernanceError,
  parseCreateGrant,
  parseCreateObjective,
  parseEmptyBody,
  parseListQuery,
  parsePatchObjective,
} from './validate.js'

type DbExecutor = ModulaDb | Transaction<Database>
type ObjectiveRow = Database['intelligence_objectives']
type GrantRow = Database['intelligence_autonomy_grants']

/** A grant expiry must be in the future and at most this far out. */
export const MAX_GRANT_LIFETIME_MS = 366 * 24 * 60 * 60_000

const OBJECTIVE_TRANSITIONS: Record<IntelligenceObjectiveStatus, readonly IntelligenceObjectiveStatus[]> = {
  active: ['paused', 'completed', 'archived'],
  paused: ['active', 'completed', 'archived'],
  completed: ['archived'],
  archived: [],
}

const objectiveNotFound = () => new GovernanceError('NOT_FOUND', 'OBJECTIVE_NOT_FOUND', 'Objective not found')
const grantNotFound = () => new GovernanceError('NOT_FOUND', 'GRANT_NOT_FOUND', 'Autonomy grant not found')

export class IntelligenceGovernanceService {
  constructor(private readonly db: ModulaDb) {}

  async createObjective(accountId: string, body: unknown): Promise<IntelligenceObjective> {
    const input = parseCreateObjective(body)
    if (input.workspaceId && !(await this.hasWorkspaceAccess(this.db, accountId, input.workspaceId))) throw objectiveNotFound()
    const now = new Date()
    const row: ObjectiveRow = {
      objective_id: uuidv7(),
      owner_account_id: accountId,
      workspace_id: input.workspaceId,
      title: input.title,
      objective: input.objective,
      status: 'active',
      created_at: now,
      updated_at: now,
    }
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('intelligence_objectives').values(row).execute()
      await this.writeEvent(trx, 'objective', row.objective_id, accountId, row.workspace_id,
        'objective.created', null, 'active', objectiveHash(row), now)
    })
    return toObjective(row)
  }

  async listObjectives(accountId: string, query: Record<string, unknown>): Promise<IntelligenceListPage<IntelligenceObjective>> {
    const input = parseListQuery(query, true)
    let rowsQuery = this.db.selectFrom('intelligence_objectives').selectAll().where('owner_account_id', '=', accountId)
    let countQuery = this.db.selectFrom('intelligence_objectives').select(sql<number>`count(*)::int`.as('count')).where('owner_account_id', '=', accountId)
    if (input.status) {
      rowsQuery = rowsQuery.where('status', '=', input.status)
      countQuery = countQuery.where('status', '=', input.status)
    }
    const total = Number((await countQuery.executeTakeFirstOrThrow()).count)
    const rows = await rowsQuery.orderBy('created_at', 'desc').orderBy('objective_id', 'desc')
      .limit(input.limit + 1).offset(input.offset).execute()
    return page(rows.map(toObjective), input, total)
  }

  async getObjective(accountId: string, objectiveId: string): Promise<IntelligenceObjective> {
    const row = await this.db.selectFrom('intelligence_objectives').selectAll()
      .where('objective_id', '=', objectiveId).where('owner_account_id', '=', accountId).executeTakeFirst()
    if (!row) throw objectiveNotFound()
    return toObjective(row)
  }

  async patchObjective(accountId: string, objectiveId: string, body: unknown): Promise<IntelligenceObjective> {
    const input = parsePatchObjective(body)
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('intelligence_objectives').selectAll()
        .where('objective_id', '=', objectiveId).where('owner_account_id', '=', accountId)
        .forUpdate().executeTakeFirst()
      if (!row) throw objectiveNotFound()
      if (row.status === 'archived') {
        throw new GovernanceError('CONFLICT', 'OBJECTIVE_ARCHIVED', 'An archived objective is not edited')
      }
      const nextStatus = input.status ?? row.status
      if (nextStatus !== row.status && !OBJECTIVE_TRANSITIONS[row.status].includes(nextStatus)) {
        throw new GovernanceError('CONFLICT', 'OBJECTIVE_TRANSITION_INVALID',
          `Objective cannot transition from ${row.status} to ${nextStatus}`)
      }
      const now = new Date()
      const updated = await trx.updateTable('intelligence_objectives')
        .set({title: input.title ?? row.title, status: nextStatus, updated_at: now})
        .where('objective_id', '=', objectiveId).returningAll().executeTakeFirstOrThrow()
      await this.writeEvent(trx, 'objective', objectiveId, accountId, row.workspace_id,
        'objective.updated', row.status, nextStatus, objectiveHash(updated), now)
      return toObjective(updated)
    })
  }

  async createGrant(accountId: string, body: unknown): Promise<AutonomyGrant> {
    const input = parseCreateGrant(body)
    const now = new Date()
    if (input.expiresAt.getTime() <= now.getTime() || input.expiresAt.getTime() - now.getTime() > MAX_GRANT_LIFETIME_MS) {
      throw new GovernanceError('VALIDATION_FAILED', 'GRANT_EXPIRY_INVALID',
        'expiresAt must be in the future and at most 366 days out')
    }
    if (input.workspaceId && !(await this.hasWorkspaceAccess(this.db, accountId, input.workspaceId))) throw grantNotFound()
    const row: GrantRow = {
      grant_id: uuidv7(),
      owner_account_id: accountId,
      workspace_id: input.workspaceId,
      capabilities: sql`${JSON.stringify(input.capabilities)}::jsonb`,
      max_tier: input.maxTier,
      max_steps: input.maxSteps,
      expires_at: input.expiresAt,
      revoked_at: null,
      created_at: now,
    }
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('intelligence_autonomy_grants').values(row).execute()
      await this.writeEvent(trx, 'autonomy_grant', row.grant_id, accountId, row.workspace_id,
        'autonomy_grant.created', null, 'active', grantHash({...row, capabilities: input.capabilities}), now)
    })
    return toGrant({...row, capabilities: input.capabilities})
  }

  async listGrants(accountId: string, query: Record<string, unknown>): Promise<IntelligenceListPage<AutonomyGrant>> {
    const input = parseListQuery(query, false)
    const total = Number((await this.db.selectFrom('intelligence_autonomy_grants')
      .select(sql<number>`count(*)::int`.as('count')).where('owner_account_id', '=', accountId)
      .executeTakeFirstOrThrow()).count)
    const rows = await this.db.selectFrom('intelligence_autonomy_grants').selectAll()
      .where('owner_account_id', '=', accountId).orderBy('created_at', 'desc').orderBy('grant_id', 'desc')
      .limit(input.limit + 1).offset(input.offset).execute()
    return page(rows.map(toGrant), input, total)
  }

  /** Idempotent: revoking a revoked grant returns it and writes no event. */
  async revokeGrant(accountId: string, grantId: string, body: unknown): Promise<AutonomyGrant> {
    parseEmptyBody(body)
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('intelligence_autonomy_grants').selectAll()
        .where('grant_id', '=', grantId).where('owner_account_id', '=', accountId)
        .forUpdate().executeTakeFirst()
      if (!row) throw grantNotFound()
      if (row.revoked_at) return toGrant(row)
      const now = new Date()
      const updated = await trx.updateTable('intelligence_autonomy_grants')
        .set({revoked_at: now}).where('grant_id', '=', grantId)
        .returningAll().executeTakeFirstOrThrow()
      await this.writeEvent(trx, 'autonomy_grant', grantId, accountId, row.workspace_id,
        'autonomy_grant.revoked', 'active', 'revoked', grantHash(updated), now)
      return toGrant(updated)
    })
  }

  /** Owner-scoped fresh read for the mission runtime grant port. */
  async readGrant(accountId: string, grantId: string): Promise<AutonomyGrant | undefined> {
    const row = await this.db.selectFrom('intelligence_autonomy_grants').selectAll()
      .where('grant_id', '=', grantId).where('owner_account_id', '=', accountId).executeTakeFirst()
    return row ? toGrant(row) : undefined
  }

  private async writeEvent(
    db: DbExecutor,
    kind: 'objective' | 'autonomy_grant',
    subjectId: string,
    accountId: string,
    workspaceId: string | null,
    eventType: Database['intelligence_governance_events']['event_type'],
    fromState: string | null,
    toState: string | null,
    subjectHash: string,
    now: Date,
  ): Promise<void> {
    await db.insertInto('intelligence_governance_events').values({
      event_id: uuidv7(),
      subject_kind: kind,
      subject_id: subjectId,
      owner_account_id: accountId,
      workspace_id: workspaceId,
      event_type: eventType,
      actor_type: 'user',
      actor_account_id: accountId,
      from_state: fromState,
      to_state: toState,
      reason_codes: sql`${JSON.stringify([])}::jsonb`,
      subject_hash: subjectHash,
      created_at: now,
    }).execute()
  }

  private async hasWorkspaceAccess(db: DbExecutor, accountId: string, workspaceId: string): Promise<boolean> {
    const row = await db.selectFrom('greenfield_developer_organisation_memberships').select('membership_id')
      .where('organisation_id', '=', workspaceId).where('account_id', '=', accountId)
      .where('state', '=', 'ACTIVE').executeTakeFirst()
    return Boolean(row)
  }
}

function page<T>(rows: T[], input: {limit: number; offset: number}, total: number): IntelligenceListPage<T> {
  return {
    items: rows.slice(0, input.limit),
    nextCursor: rows.length > input.limit ? String(input.offset + input.limit) : null,
    limit: input.limit,
    total,
  }
}

function toObjective(row: ObjectiveRow): IntelligenceObjective {
  return {
    id: row.objective_id,
    userId: row.owner_account_id,
    workspaceId: row.workspace_id ?? undefined,
    title: row.title,
    objective: row.objective,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

function toGrant(row: GrantRow): AutonomyGrant {
  return {
    id: row.grant_id,
    userId: row.owner_account_id,
    workspaceId: row.workspace_id ?? undefined,
    capabilities: Array.isArray(row.capabilities)
      ? row.capabilities.filter((item): item is string => typeof item === 'string')
      : [],
    maxTier: row.max_tier,
    maxSteps: row.max_steps,
    expiresAt: row.expires_at.toISOString(),
    revokedAt: row.revoked_at?.toISOString(),
    createdAt: row.created_at.toISOString(),
  }
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function objectiveHash(row: ObjectiveRow): string {
  return hash([row.objective_id, row.owner_account_id, row.workspace_id, row.title, row.objective, row.status])
}

function grantHash(row: GrantRow): string {
  return hash([row.grant_id, row.owner_account_id, row.workspace_id, row.capabilities, row.max_tier,
    row.max_steps, row.expires_at.toISOString(), row.revoked_at?.toISOString() ?? null])
}
