import {randomUUID} from 'node:crypto'
import type {Kysely, Transaction} from 'kysely'
import type {
  CreateGoalInput,
  GoalDto,
  GoalProgressEntryDto,
  GoalStatus,
  RecordGoalProgressInput,
  UpdateGoalInput,
} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {AuditRepository} from '../audit/repository.js'
import {isValidTimeZone} from '../push/service.js'

type Exec = Kysely<Database> | Transaction<Database>
type GoalRow = Database['greenfield_goals']
type EntryRow = Database['greenfield_goal_progress_entries']

export type GoalRequestContext = {
  accountId?: string | null
  requestId?: string | null
  correlationId?: string | null
}

/** DESIGN §2.2: at most 100 non-deleted goals per actor. */
export const GOAL_CAP = 100
/** DESIGN §3.3: entries-per-goal sanity cap, bounding read cost. */
export const GOAL_ENTRY_CAP = 10_000
export const GOAL_TITLE_MAX = 120
export const GOAL_UNIT_MAX = 24
export const GOAL_NOTE_MAX = 280
export const GOAL_AMOUNT_MAX = 1e9

export function domainError(
  message: string,
  code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT',
  details?: Record<string, unknown>,
) {
  return Object.assign(new Error(message), {code, ...(details ? {details} : {})})
}

function auditContext(context: GoalRequestContext) {
  return {
    accountId: context.accountId ?? null,
    requestId: context.requestId ?? null,
    correlationId: context.correlationId ?? context.requestId ?? null,
  }
}

/** Amounts are NUMERIC(14,2): finite, |v| <= 1e9, at most 2 decimal places. */
function assertAmount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw domainError(`${field} must be a finite number`, 'VALIDATION_FAILED')
  }
  if (Math.abs(value) > GOAL_AMOUNT_MAX) {
    throw domainError(`${field} must be at most ${GOAL_AMOUNT_MAX}`, 'VALIDATION_FAILED')
  }
  if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) {
    throw domainError(`${field} must have at most 2 decimal places`, 'VALIDATION_FAILED')
  }
  return Math.round(value * 100) / 100
}

function normalizeTitle(value: unknown): string {
  if (typeof value !== 'string') throw domainError('Goal title is required', 'VALIDATION_FAILED')
  const title = value.trim()
  if (title.length < 1 || title.length > GOAL_TITLE_MAX) {
    throw domainError(`Goal title must be 1-${GOAL_TITLE_MAX} characters`, 'VALIDATION_FAILED')
  }
  return title
}

function normalizeUnit(value: unknown): string {
  if (value === undefined || value === null) return 'times'
  if (typeof value !== 'string') throw domainError('Goal unit must be text', 'VALIDATION_FAILED')
  const unit = value.trim()
  if (unit.length < 1 || unit.length > GOAL_UNIT_MAX) {
    throw domainError(`Goal unit must be 1-${GOAL_UNIT_MAX} characters`, 'VALIDATION_FAILED')
  }
  return unit
}

function normalizeDeadline(value: unknown): Date | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw domainError('Goal deadline must be an ISO instant', 'VALIDATION_FAILED')
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) throw domainError('Goal deadline must be a valid ISO instant', 'VALIDATION_FAILED')
  return parsed
}

function normalizeNote(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw domainError('Progress note must be text', 'VALIDATION_FAILED')
  const note = value.trim()
  if (note.length > GOAL_NOTE_MAX) {
    throw domainError(`Progress note must be at most ${GOAL_NOTE_MAX} characters`, 'VALIDATION_FAILED')
  }
  return note || null
}

function normalizeIdempotencyKey(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw domainError('Idempotency key must be text', 'VALIDATION_FAILED')
  const key = value.trim()
  if (key.length > 200) throw domainError('Idempotency key is too long', 'VALIDATION_FAILED')
  return key || null
}

type NormalizedCreate = {
  idempotencyKey: string | null
  title: string
  unit: string
  targetAmount: number
  deadlineAt: Date | null
}

function normalizeCreate(input: CreateGoalInput): NormalizedCreate {
  const targetAmount = assertAmount(input.targetAmount, 'targetAmount')
  if (targetAmount <= 0) throw domainError('targetAmount must be greater than 0', 'VALIDATION_FAILED')
  return {
    idempotencyKey: normalizeIdempotencyKey(input.idempotencyKey),
    title: normalizeTitle(input.title),
    unit: normalizeUnit(input.unit),
    targetAmount,
    deadlineAt: normalizeDeadline(input.deadlineAt),
  }
}

function sameCreatePayload(row: GoalRow, normalized: NormalizedCreate): boolean {
  return row.title === normalized.title
    && row.unit === normalized.unit
    && Number(row.target_amount) === normalized.targetAmount
    && (row.deadline_at?.getTime() ?? null) === (normalized.deadlineAt?.getTime() ?? null)
}

/** 'YYYY-MM-DD' calendar date of an instant in an IANA zone. */
export function localDateString(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(instant)
  const get = (type: string) => parts.find(part => part.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}`
}

function dayNumber(day: string): number {
  const [year, month, date] = day.split('-').map(Number)
  return Math.floor(Date.UTC(year!, month! - 1, date!) / 86_400_000)
}

/**
 * Pure streak math over distinct local progress days (DESIGN §3.3): the
 * bonding computeBonding semantics ported to local dates. `todayLocal`
 * is injected so tests pin the clock instead of touching it. A streak is
 * alive when the last progress day is today or yesterday (local).
 */
export function computeGoalStreak(localDays: string[], todayLocal: string): number {
  const unique = [...new Set(localDays)].sort()
  const last = unique.at(-1)
  if (last === undefined) return 0
  const gap = dayNumber(todayLocal) - dayNumber(last)
  if (gap !== 0 && gap !== 1) return 0
  let streak = 1
  for (let index = unique.length - 2; index >= 0; index -= 1) {
    if (dayNumber(unique[index + 1]!) - dayNumber(unique[index]!) === 1) streak += 1
    else break
  }
  return streak
}

/**
 * Pure history math over the same distinct local progress days as
 * computeGoalStreak (find 58): how many days carried positive progress
 * at all, and the longest consecutive run ever. Derived on every read,
 * never stored, so a timezone change re-derives them from the instants
 * exactly like the current streak. Deliberately no grace or freeze day:
 * goals have no declared cadence, so forgiving a specific miss would
 * invent a schedule the person never set and make streakCurrentDays
 * untrue. Forgiveness here is that history survives a miss.
 */
export function computeGoalProgressHistory(
  localDays: string[],
): {progressDays: number; streakLongestDays: number} {
  const unique = [...new Set(localDays)].sort()
  let longest = 0
  let run = 0
  for (let index = 0; index < unique.length; index += 1) {
    run = index > 0 && dayNumber(unique[index]!) - dayNumber(unique[index - 1]!) === 1 ? run + 1 : 1
    if (run > longest) longest = run
  }
  return {progressDays: unique.length, streakLongestDays: longest}
}

function entryToDto(row: EntryRow): GoalProgressEntryDto {
  return {
    id: row.entry_id,
    goalId: row.goal_id,
    amountDelta: Number(row.amount_delta),
    note: row.note,
    recordedAt: row.recorded_at.toISOString(),
  }
}

function decodeGoalCursor(cursor: string | null): {updatedAt: Date; id: string} | null {
  if (!cursor) return null
  const split = cursor.lastIndexOf('|')
  if (split < 1) throw domainError('Invalid cursor', 'VALIDATION_FAILED')
  const updatedAt = new Date(cursor.slice(0, split))
  const id = cursor.slice(split + 1)
  if (Number.isNaN(updatedAt.getTime()) || !id) throw domainError('Invalid cursor', 'VALIDATION_FAILED')
  return {updatedAt, id}
}

/**
 * Personal goals (DESIGN ~/workspace/modula-goals/DESIGN.md). Owner
 * scoping by the caller's personal actor on every query — a goal id
 * belonging to another actor is indistinguishable from nonexistent
 * (NOT_FOUND), exactly as drafts. The X-Acting-Actor header is never
 * consulted: goals are personal-actor only in v1.
 *
 * Progress is append-only history; currentAmount, progressPercent,
 * progressUpdatedAt and streakCurrentDays are computed in the read path
 * from the entries, never stored. Completion flips inside the
 * record-progress transaction, exactly once (§3.2).
 */
export class GoalService {
  constructor(private readonly db: ModulaDb) {}

  async list(
    actorId: string,
    status: GoalStatus | 'all',
    limit: number,
    cursor: string | null,
  ): Promise<GoalDto[]> {
    const decoded = decodeGoalCursor(cursor)
    let query = this.db.selectFrom('greenfield_goals').selectAll()
      .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null)
      .orderBy('updated_at', 'desc').orderBy('goal_id', 'desc').limit(limit + 1)
    if (status !== 'all') query = query.where('status', '=', status)
    if (decoded) {
      query = query.where(eb => eb.or([
        eb('updated_at', '<', decoded.updatedAt),
        eb.and([eb('updated_at', '=', decoded.updatedAt), eb('goal_id', '<', decoded.id)]),
      ]))
    }
    const rows = await query.execute()
    return Promise.all(rows.map(row => this.toDto(this.db, row)))
  }

  async get(actorId: string, goalId: string): Promise<{goal: GoalDto; recentProgress: GoalProgressEntryDto[]}> {
    const row = await this.ownedGoal(this.db, actorId, goalId)
    const goal = await this.toDto(this.db, row)
    const entries = await this.db.selectFrom('greenfield_goal_progress_entries').selectAll()
      .where('goal_id', '=', goalId)
      .orderBy('recorded_at', 'desc').orderBy('entry_id', 'desc').limit(20).execute()
    return {goal, recentProgress: entries.map(entryToDto)}
  }

  async create(
    actorId: string,
    input: CreateGoalInput,
    context: GoalRequestContext = {},
  ): Promise<{goal: GoalDto; created: boolean}> {
    const normalized = normalizeCreate(input)
    if (normalized.idempotencyKey) {
      const existing = await this.db.selectFrom('greenfield_goals').selectAll()
        .where('owner_actor_id', '=', actorId).where('idempotency_key', '=', normalized.idempotencyKey)
        .where('deleted_at', 'is', null).executeTakeFirst()
      if (existing) {
        if (!sameCreatePayload(existing, normalized)) {
          throw domainError('Idempotency key was already used with a different goal payload', 'CONFLICT')
        }
        return {goal: await this.toDto(this.db, existing), created: false}
      }
    }
    const id = `goal_${randomUUID()}`
    const now = new Date()
    try {
      await this.db.transaction().execute(async trx => {
        const count = await trx.selectFrom('greenfield_goals')
          .select(eb => eb.fn.countAll<string>().as('count'))
          .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
        if (Number(count.count) >= GOAL_CAP) {
          throw domainError(`Goal cap reached (${GOAL_CAP} goals per account)`, 'CONFLICT')
        }
        await trx.insertInto('greenfield_goals').values({
          goal_id: id, owner_actor_id: actorId, idempotency_key: normalized.idempotencyKey,
          title: normalized.title, unit: normalized.unit,
          target_amount: String(normalized.targetAmount), deadline_at: normalized.deadlineAt,
          status: 'active', completed_at: null, created_at: now, updated_at: now,
          deleted_at: null, version: 1,
        }).execute()
        await new AuditRepository(trx).append('goal.created', {targetAmount: normalized.targetAmount},
          {type: 'goal', id, actorId}, auditContext(context))
      })
    } catch (error) {
      if (normalized.idempotencyKey && (error as {code?: string})?.code === '23505') {
        const existing = await this.db.selectFrom('greenfield_goals').selectAll()
          .where('owner_actor_id', '=', actorId).where('idempotency_key', '=', normalized.idempotencyKey)
          .where('deleted_at', 'is', null).executeTakeFirst()
        if (existing) {
          if (!sameCreatePayload(existing, normalized)) {
            throw domainError('Idempotency key was already used with a different goal payload', 'CONFLICT')
          }
          return {goal: await this.toDto(this.db, existing), created: false}
        }
      }
      throw error
    }
    const row = await this.ownedGoal(this.db, actorId, id)
    return {goal: await this.toDto(this.db, row), created: true}
  }

  async update(
    actorId: string,
    goalId: string,
    input: UpdateGoalInput,
    context: GoalRequestContext = {},
  ): Promise<GoalDto> {
    await this.db.transaction().execute(async trx => {
      const row = await this.ownedGoal(trx, actorId, goalId, true)
      if (row.version !== input.expectedVersion) {
        throw domainError('Goal version conflict', 'CONFLICT', {goal: await this.toDto(trx, row)})
      }
      const title = input.title !== undefined ? normalizeTitle(input.title) : row.title
      const deadlineAt = input.deadlineAt !== undefined ? normalizeDeadline(input.deadlineAt) : row.deadline_at
      const now = new Date()
      await trx.updateTable('greenfield_goals').set({
        title, deadline_at: deadlineAt, updated_at: now, version: row.version + 1,
      }).where('goal_id', '=', goalId).where('version', '=', input.expectedVersion).executeTakeFirstOrThrow()
      await new AuditRepository(trx).append('goal.updated', {expectedVersion: input.expectedVersion},
        {type: 'goal', id: goalId, actorId}, auditContext(context))
    })
    const row = await this.ownedGoal(this.db, actorId, goalId)
    return this.toDto(this.db, row)
  }

  async recordProgress(
    actorId: string,
    goalId: string,
    input: RecordGoalProgressInput,
    context: GoalRequestContext = {},
  ): Promise<{goal: GoalDto; entry: GoalProgressEntryDto; created: boolean}> {
    const amountDelta = assertAmount(input.amountDelta, 'amountDelta')
    if (amountDelta === 0) throw domainError('amountDelta must be non-zero', 'VALIDATION_FAILED')
    const note = normalizeNote(input.note)
    const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey)
    try {
      return await this.db.transaction().execute(async trx => {
        const row = await this.ownedGoal(trx, actorId, goalId, true)
        if (idempotencyKey) {
          const existing = await trx.selectFrom('greenfield_goal_progress_entries').selectAll()
            .where('goal_id', '=', goalId).where('idempotency_key', '=', idempotencyKey).executeTakeFirst()
          if (existing) {
            // Replay of an already-recorded entry: return it untouched,
            // even if the goal has since completed — never re-fire the
            // completion transition or re-stamp completedAt (§3.2).
            return {goal: await this.toDto(trx, row), entry: entryToDto(existing), created: false}
          }
        }
        if (row.status !== 'active') {
          throw domainError(
            row.status === 'completed' ? 'Goal is already completed' : 'Goal is archived',
            'CONFLICT', {goal: await this.toDto(trx, row)})
        }
        const count = await trx.selectFrom('greenfield_goal_progress_entries')
          .select(eb => eb.fn.countAll<string>().as('count'))
          .where('goal_id', '=', goalId).executeTakeFirstOrThrow()
        if (Number(count.count) >= GOAL_ENTRY_CAP) {
          throw domainError(`Progress entry cap reached (${GOAL_ENTRY_CAP} entries per goal)`, 'CONFLICT')
        }
        const entryId = `gpe_${randomUUID()}`
        const now = new Date()
        const inserted = await trx.insertInto('greenfield_goal_progress_entries').values({
          entry_id: entryId, goal_id: goalId, idempotency_key: idempotencyKey,
          amount_delta: String(amountDelta), note, recorded_at: now,
        }).returningAll().executeTakeFirstOrThrow()
        const aggregate = await this.aggregate(trx, goalId)
        const target = Number(row.target_amount)
        const completes = aggregate.sum >= target
        await trx.updateTable('greenfield_goals').set({
          ...(completes ? {status: 'completed' as const, completed_at: now} : {}),
          updated_at: now, version: row.version + 1,
        }).where('goal_id', '=', goalId).where('version', '=', row.version).executeTakeFirstOrThrow()
        await new AuditRepository(trx).append('goal.progress-recorded', {amountDelta},
          {type: 'goal', id: goalId, actorId}, auditContext(context))
        if (completes) {
          await new AuditRepository(trx).append('goal.completed', {targetAmount: target},
            {type: 'goal', id: goalId, actorId}, auditContext(context))
        }
        const updated = await this.ownedGoal(trx, actorId, goalId)
        return {goal: await this.toDto(trx, updated), entry: entryToDto(inserted), created: true}
      })
    } catch (error) {
      // Concurrent insert with the same entry idempotency key: the unique
      // index fired after our in-transaction read. Read the winner back
      // and replay it instead of double-counting.
      if (idempotencyKey && (error as {code?: string})?.code === '23505') {
        const row = await this.ownedGoal(this.db, actorId, goalId)
        const existing = await this.db.selectFrom('greenfield_goal_progress_entries').selectAll()
          .where('goal_id', '=', goalId).where('idempotency_key', '=', idempotencyKey).executeTakeFirst()
        if (existing) return {goal: await this.toDto(this.db, row), entry: entryToDto(existing), created: false}
      }
      throw error
    }
  }

  async archive(
    actorId: string,
    goalId: string,
    expectedVersion: number,
    context: GoalRequestContext = {},
  ): Promise<GoalDto> {
    await this.db.transaction().execute(async trx => {
      const row = await this.ownedGoal(trx, actorId, goalId, true)
      if (row.version !== expectedVersion) {
        throw domainError('Goal version conflict', 'CONFLICT', {goal: await this.toDto(trx, row)})
      }
      if (row.status === 'archived') {
        throw domainError('Goal is already archived', 'CONFLICT', {goal: await this.toDto(trx, row)})
      }
      const now = new Date()
      await trx.updateTable('greenfield_goals').set({
        status: 'archived', updated_at: now, version: row.version + 1,
      }).where('goal_id', '=', goalId).where('version', '=', expectedVersion).executeTakeFirstOrThrow()
      await new AuditRepository(trx).append('goal.archived', {expectedVersion},
        {type: 'goal', id: goalId, actorId}, auditContext(context))
    })
    const row = await this.ownedGoal(this.db, actorId, goalId)
    return this.toDto(this.db, row)
  }

  async remove(
    actorId: string,
    goalId: string,
    expectedVersion: number,
    context: GoalRequestContext = {},
  ): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const row = await this.ownedGoal(trx, actorId, goalId, true)
      if (row.version !== expectedVersion) {
        throw domainError('Goal version conflict', 'CONFLICT', {goal: await this.toDto(trx, row)})
      }
      const now = new Date()
      await trx.updateTable('greenfield_goals')
        .set({deleted_at: now, updated_at: now, version: row.version + 1})
        .where('goal_id', '=', goalId).execute()
      await new AuditRepository(trx).append('goal.deleted', {expectedVersion},
        {type: 'goal', id: goalId, actorId}, auditContext(context))
    })
  }

  private async ownedGoal(
    db: Exec,
    actorId: string,
    goalId: string,
    forUpdate = false,
  ): Promise<GoalRow> {
    let query = db.selectFrom('greenfield_goals').selectAll()
      .where('goal_id', '=', goalId).where('owner_actor_id', '=', actorId)
      .where('deleted_at', 'is', null)
    if (forUpdate) query = query.forUpdate()
    const row = await query.executeTakeFirst()
    if (!row) throw domainError('Goal not found', 'NOT_FOUND')
    return row
  }

  private async aggregate(db: Exec, goalId: string): Promise<{sum: number; lastRecordedAt: Date | null; count: number}> {
    const row = await db.selectFrom('greenfield_goal_progress_entries')
      .select(eb => [
        eb.fn.sum<string>('amount_delta').as('sum'),
        eb.fn.max('recorded_at').as('last'),
        eb.fn.countAll<string>().as('count'),
      ])
      .where('goal_id', '=', goalId).executeTakeFirstOrThrow()
    return {
      sum: Math.max(0, Number(row.sum ?? 0)),
      lastRecordedAt: row.last ?? null,
      count: Number(row.count ?? 0),
    }
  }

  /** The actor's streak timezone: push-preferences zone, UTC fallback (§3.3). */
  private async actorTimeZone(db: Exec, actorId: string): Promise<string> {
    const prefs = await db.selectFrom('push_notification_preferences').select('timezone')
      .where('actor_id', '=', actorId).executeTakeFirst()
    const zone = prefs?.timezone
    return zone && isValidTimeZone(zone) ? zone : 'UTC'
  }

  private async toDto(db: Exec, row: GoalRow): Promise<GoalDto> {
    const aggregate = await this.aggregate(db, row.goal_id)
    const target = Number(row.target_amount)
    const timeZone = await this.actorTimeZone(db, row.owner_actor_id)
    const positive = await db.selectFrom('greenfield_goal_progress_entries').select('recorded_at')
      .where('goal_id', '=', row.goal_id).where('amount_delta', '>', '0')
      .orderBy('recorded_at', 'asc').execute()
    const localDays = positive.map(entry => localDateString(entry.recorded_at, timeZone))
    const streak = computeGoalStreak(localDays, localDateString(new Date(), timeZone))
    return {
      id: row.goal_id,
      idempotencyKey: row.idempotency_key,
      title: row.title,
      unit: row.unit,
      targetAmount: target,
      currentAmount: aggregate.sum,
      progressPercent: target > 0 ? Math.min(100, Math.floor(100 * aggregate.sum / target)) : 0,
      progressUpdatedAt: aggregate.lastRecordedAt?.toISOString() ?? null,
      deadlineAt: row.deadline_at?.toISOString() ?? null,
      status: row.status,
      completedAt: row.completed_at?.toISOString() ?? null,
      streakCurrentDays: streak,
      ...computeGoalProgressHistory(localDays),
      version: row.version,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }
}
