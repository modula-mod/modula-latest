/**
 * Find 25: provenance chips and corrections for AI answers.
 *
 * Real infrastructure, used honestly: the request ledger already records,
 * content-free, the policy-filtered context fragments provided to the
 * model (sourceType / sourceId / classification -- see contextSummary in
 * provider-runtime-service). This surface exposes exactly that to the
 * execution owner as chips. It is NOT a citation: nothing proves the
 * model used a given fragment, and `meaning` says so in the payload.
 * Fragments without a source id are counted, never invented into chips;
 * redacted fragments are counted only. Another account gets NOT_FOUND,
 * so private source ids never cross accounts.
 *
 * Corrections are the owner's flag on their own answer, optionally pinned
 * to a source that really was in that execution's context (anything else
 * is refused). The ledger records no source owner, so no producer can be
 * flagged yet -- `flagScope: 'owner_only'` states that rather than
 * pretending a notification happened. Events are append-only (185).
 *
 * Nodus on-device answers never reach this service and are out of scope.
 */
import {randomUUID} from 'node:crypto'
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {moduleError} from '../modules/module-errors.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

type RouteConfig = Record<string, unknown>
type Fragment = {sourceType?: unknown; sourceId?: unknown; classification?: unknown; retentionPolicy?: unknown}

export class AnswerProvenanceService {
  constructor(private readonly db: ModulaDb) {}

  private async ownExecution(accountId: string, executionId: string) {
    const row = await this.db.selectFrom('ai_executions')
      .innerJoin('greenfield_ai_request_ledger', 'greenfield_ai_request_ledger.request_id', 'ai_executions.request_id')
      .select([
        'ai_executions.execution_id as execution_id', 'ai_executions.status as status',
        'ai_executions.module_id as module_id', 'ai_executions.created_at as created_at',
        'greenfield_ai_request_ledger.context_summary as context_summary',
      ])
      .where('ai_executions.execution_id', '=', executionId)
      .where('ai_executions.account_id', '=', accountId)
      .executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', 'AI execution not found')
    return row
  }

  private sources(contextSummary: unknown) {
    const summary = (contextSummary && typeof contextSummary === 'object' ? contextSummary : {}) as Record<string, unknown>
    const allowed = Array.isArray(summary.allowedFragments) ? summary.allowedFragments as Fragment[] : []
    const chips = allowed
      .filter(f => typeof f.sourceId === 'string' && f.sourceId && typeof f.sourceType === 'string')
      .map(f => ({
        sourceType: f.sourceType as string, sourceId: f.sourceId as string,
        classification: typeof f.classification === 'string' ? f.classification : null,
      }))
    return {
      chips,
      unidentifiedFragments: allowed.length - chips.length,
      redactedFragments: Array.isArray(summary.redactedFragments) ? summary.redactedFragments.length : 0,
      molibooIdentityAttached: summary.molibooIdentityAttached === true,
    }
  }

  async provenance(accountId: string, executionId: string) {
    const row = await this.ownExecution(accountId, executionId)
    // Bounded: newest 200 corrections, truncation stated, never an
    // unbounded list.
    const page = await this.db.selectFrom('ai_answer_corrections').selectAll()
      .where('execution_id', '=', executionId).where('owner_account_id', '=', accountId)
      .orderBy('created_at', 'desc').limit(201).execute()
    const correctionsTruncated = page.length > 200
    const corrections = page.slice(0, 200).reverse()
    const {chips, ...rest} = this.sources(row.context_summary)
    const openSources = await this.db.selectFrom('ai_answer_corrections')
      .select(['source_type', 'source_id']).distinct()
      .where('execution_id', '=', executionId).where('owner_account_id', '=', accountId)
      .where('state', '=', 'open').where('source_id', 'is not', null).execute()
    const openBySource = new Set(openSources.map(c => `${c.source_type}:${c.source_id}`))
    return {
      executionId: row.execution_id, status: row.status, moduleId: row.module_id,
      meaning: 'context_provided_not_citation',
      sources: chips.map(c => ({...c, correctionOpen: openBySource.has(`${c.sourceType}:${c.sourceId}`)})),
      ...rest,
      corrections: corrections.map(correctionDto),
      correctionsTruncated,
    }
  }

  async openCorrection(accountId: string, executionId: string, body: unknown) {
    const row = await this.ownExecution(accountId, executionId)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw moduleError('VALIDATION_FAILED', 'Correction must be an object')
    const b = body as Record<string, unknown>
    for (const k of Object.keys(b)) {
      if (!['note', 'sourceType', 'sourceId'].includes(k)) throw moduleError('VALIDATION_FAILED', `Unknown correction field: ${k}`)
    }
    if (typeof b.note !== 'string' || !b.note.trim() || b.note.length > 2000) throw moduleError('VALIDATION_FAILED', 'note must be 1..2000 characters')
    const hasSource = b.sourceType !== undefined || b.sourceId !== undefined
    if (hasSource) {
      const {chips} = this.sources(row.context_summary)
      if (!chips.some(c => c.sourceType === b.sourceType && c.sourceId === b.sourceId)) {
        throw moduleError('VALIDATION_FAILED', 'That source was not in this execution\'s recorded context')
      }
      // A recorded source longer than the correction table admits is a
      // clean refusal, not a database 500.
      if ((b.sourceType as string).length > 120 || (b.sourceId as string).length > 500) {
        throw moduleError('VALIDATION_FAILED', 'That source identifier is too long to pin a correction to')
      }
    }
    const correctionId = randomUUID()
    return this.db.transaction().execute(async tx => {
      const correction = await tx.insertInto('ai_answer_corrections').values({
        correction_id: correctionId, execution_id: executionId, owner_account_id: accountId,
        source_type: hasSource ? b.sourceType as string : null,
        source_id: hasSource ? b.sourceId as string : null,
        note: (b.note as string).trim(), state: 'open', created_at: new Date(), updated_at: new Date(),
      }).returningAll().executeTakeFirstOrThrow()
      await tx.insertInto('ai_answer_correction_events').values({
        event_id: randomUUID(), correction_id: correctionId, execution_id: executionId,
        owner_account_id: accountId, event_type: 'correction.opened', created_at: new Date(),
      }).execute()
      return correctionDto(correction)
    })
  }

  async withdrawCorrection(accountId: string, executionId: string, correctionId: string) {
    await this.ownExecution(accountId, executionId)
    return this.db.transaction().execute(async tx => {
      const updated = await tx.updateTable('ai_answer_corrections')
        .set({state: 'withdrawn', updated_at: new Date()})
        .where('correction_id', '=', correctionId).where('execution_id', '=', executionId)
        .where('owner_account_id', '=', accountId).where('state', '=', 'open')
        .returningAll().executeTakeFirst()
      if (!updated) {
        const exists = await tx.selectFrom('ai_answer_corrections').select(['state'])
          .where('correction_id', '=', correctionId).where('execution_id', '=', executionId).where('owner_account_id', '=', accountId).executeTakeFirst()
        throw exists
          ? moduleError('CONFLICT', 'Correction is not open')
          : moduleError('NOT_FOUND', 'Correction not found')
      }
      await tx.insertInto('ai_answer_correction_events').values({
        event_id: randomUUID(), correction_id: correctionId, execution_id: executionId,
        owner_account_id: accountId, event_type: 'correction.withdrawn', created_at: new Date(),
      }).execute()
      return correctionDto(updated)
    })
  }
}

function correctionDto(row: {
  correction_id: string; execution_id: string; source_type: string | null; source_id: string | null
  note: string; state: string; created_at: Date; updated_at: Date
}) {
  return {
    correctionId: row.correction_id, executionId: row.execution_id,
    sourceType: row.source_type, sourceId: row.source_id, note: row.note, state: row.state,
    flagScope: 'owner_only',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  }
}

async function requireGreenfieldAuth(request: FastifyRequest, reply: FastifyReply, sessions: GreenfieldSessionService) {
  const raw = request.headers.authorization
  const header = Array.isArray(raw) ? raw[0] : raw
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''
  const auth = token ? await sessions.resolveAccess(token) : null
  if (!auth) reply.code(statusForError('UNAUTHENTICATED')).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
  return auth
}

function sendMapped(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? (error as {code: unknown}).code : 'SERVER_ERROR'
  if (typeof code === 'string' && ['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'UNAUTHENTICATED'].includes(code)) {
    return reply.code(statusForError(code as never)).send(failureEnvelope(code as never, error instanceof Error ? error.message : fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

export async function registerAnswerProvenanceRoutes(
  app: FastifyInstance, db: ModulaDb, sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: RouteConfig; writeConfig: RouteConfig},
): Promise<void> {
  const service = new AnswerProvenanceService(db)
  const p = (request: FastifyRequest) => request.params as {executionId?: string; correctionId?: string}

  app.get('/v1/ai/executions/:executionId/provenance', {...routeConfig.profileConfig}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await service.provenance(auth.accountId, String(p(request).executionId ?? '')), request.id)) }
    catch (error) { return sendMapped(reply, error, request.id, 'Answer provenance failed') }
  })

  app.post('/v1/ai/executions/:executionId/corrections', {...routeConfig.writeConfig}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.code(201).send(successEnvelope(await service.openCorrection(auth.accountId, String(p(request).executionId ?? ''), request.body ?? {}), request.id)) }
    catch (error) { return sendMapped(reply, error, request.id, 'Correction failed') }
  })

  app.post('/v1/ai/executions/:executionId/corrections/:correctionId/withdraw', {...routeConfig.writeConfig}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await service.withdrawCorrection(auth.accountId, String(p(request).executionId ?? ''), String(p(request).correctionId ?? '')), request.id)) }
    catch (error) { return sendMapped(reply, error, request.id, 'Correction withdrawal failed') }
  })
}
