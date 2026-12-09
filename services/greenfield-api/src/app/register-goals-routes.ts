import type {CreateGoalInput, RecordGoalProgressInput, UpdateGoalInput} from '@modula/api-contracts'
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {GoalService} from '../domains/goals/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {decodeCursor, parseLimit, toCursorPage} from '../transport/pagination.js'

type RateConfig = Record<string, unknown>

const goalParams = {type: 'object', additionalProperties: false, required: ['goalId'],
  properties: {goalId: {type: 'string', minLength: 1, maxLength: 64}}}
const listQuery = {type: 'object', additionalProperties: false, properties: {
  status: {type: 'string', enum: ['active', 'completed', 'archived', 'all']},
  limit: {type: 'integer', minimum: 1, maximum: 50}, cursor: {type: 'string', minLength: 1, maxLength: 512},
}}
const expectedVersionQuery = {type: 'object', additionalProperties: false, required: ['expectedVersion'],
  properties: {expectedVersion: {type: 'integer', minimum: 1}}}
const expectedVersionBody = {type: 'object', additionalProperties: false, required: ['expectedVersion'],
  properties: {expectedVersion: {type: 'integer', minimum: 1}}}

function sendError(reply: FastifyReply, code: any, message: string, requestId: string, details?: Record<string, unknown>) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId, details ? {details} : undefined))
}

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = (error as {code?: string})?.code
  if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'UNAUTHENTICATED', 'CAPABILITY_DISABLED'].includes(code ?? '')) {
    const details = (error as {details?: Record<string, unknown>})?.details
    return sendError(reply, code, (error as Error).message || fallback, requestId, details)
  }
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

function rejectUnknownBody(allowed: readonly string[]) {
  const permitted = new Set(allowed)
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) return
    const unknown = Object.keys(request.body as Record<string, unknown>).filter(key => !permitted.has(key))
    if (unknown.length > 0) return sendError(reply, 'VALIDATION_FAILED', `Unknown request field: ${unknown[0]}`, request.id)
  }
}

/**
 * Goals routes (migration 175; DESIGN ~/workspace/modula-goals/
 * DESIGN.md §2). Personal-actor only: the X-Acting-Actor header is
 * deliberately never read here — resolveActingActor is not called, so a
 * goal can never be created, read or progressed as a page or any other
 * identity. Every route gates on `social:read` (the company-pages
 * precedent for personal-actor routes; no new capability is minted).
 *
 * There is deliberately NO POST /:goalId/complete endpoint: completion
 * is a fact the server derives when recorded progress reaches the
 * target, inside the record-progress transaction.
 *
 * `config` is accepted for signature parity with the neighbouring
 * register-*-routes functions; the goals service needs no config.
 */
export async function registerGoalsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  void config
  const goals = new GoalService(db)
  const {profileConfig, writeConfig, mutationsAllowed} = options
  const mutationGate = (reply: FastifyReply, requestId: string) => {
    if (mutationsAllowed) return true
    sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', requestId)
    return false
  }
  const contextFor = (request: FastifyRequest) => ({
    requestId: request.id, correlationId: request.id, accountId: request.auth?.accountId ?? null,
  })

  app.post('/v1/me/goals', {
    ...writeConfig, preValidation: rejectUnknownBody(['idempotencyKey', 'title', 'unit', 'targetAmount', 'deadlineAt']),
    schema: {body: {type: 'object', additionalProperties: false, required: ['title', 'targetAmount'], properties: {
      idempotencyKey: {type: 'string', minLength: 1, maxLength: 200},
      title: {type: 'string', minLength: 1, maxLength: 120},
      unit: {type: 'string', minLength: 1, maxLength: 24},
      targetAmount: {type: 'number', exclusiveMinimum: 0, maximum: 1e9},
      deadlineAt: {type: ['string', 'null'], maxLength: 64},
    }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const outcome = await goals.create(auth.actorId, request.body as CreateGoalInput, contextFor(request))
      return reply.code(outcome.created ? 201 : 200).send(successEnvelope({goal: outcome.goal}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to create goal') }
  })

  app.get('/v1/me/goals', {...profileConfig, schema: {querystring: listQuery}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const query = (request.query ?? {}) as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const status = (typeof query.status === 'string' ? query.status : 'active') as 'active' | 'completed' | 'archived' | 'all'
      const items = await goals.list(auth.actorId, status, limit, decodeCursor(query.cursor))
      return reply.send(successEnvelope(toCursorPage(items, limit, item => `${item.updatedAt}|${item.id}`), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to list goals') }
  })

  app.get('/v1/me/goals/:goalId', {...profileConfig, schema: {params: goalParams}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {goalId} = request.params as {goalId: string}
      const outcome = await goals.get(auth.actorId, goalId)
      return reply.send(successEnvelope(outcome, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load goal') }
  })

  app.patch('/v1/me/goals/:goalId', {
    ...writeConfig, preValidation: rejectUnknownBody(['expectedVersion', 'title', 'deadlineAt']),
    schema: {params: goalParams, body: {type: 'object', additionalProperties: false,
      required: ['expectedVersion'], minProperties: 2, properties: {
        expectedVersion: {type: 'integer', minimum: 1},
        title: {type: 'string', minLength: 1, maxLength: 120},
        deadlineAt: {type: ['string', 'null'], maxLength: 64},
      }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {goalId} = request.params as {goalId: string}
      const goal = await goals.update(auth.actorId, goalId, request.body as UpdateGoalInput, contextFor(request))
      return reply.send(successEnvelope({goal}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to update goal') }
  })

  app.post('/v1/me/goals/:goalId/progress', {
    ...writeConfig, preValidation: rejectUnknownBody(['amountDelta', 'note', 'idempotencyKey']),
    schema: {params: goalParams, body: {type: 'object', additionalProperties: false,
      required: ['amountDelta'], properties: {
        amountDelta: {type: 'number'},
        note: {type: ['string', 'null'], maxLength: 280},
        idempotencyKey: {type: 'string', minLength: 1, maxLength: 200},
      }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {goalId} = request.params as {goalId: string}
      const outcome = await goals.recordProgress(auth.actorId, goalId, request.body as RecordGoalProgressInput, contextFor(request))
      return reply.code(outcome.created ? 201 : 200).send(successEnvelope(outcome, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to record goal progress') }
  })

  app.post('/v1/me/goals/:goalId/archive', {
    ...writeConfig, preValidation: rejectUnknownBody(['expectedVersion']),
    schema: {params: goalParams, body: expectedVersionBody},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {goalId} = request.params as {goalId: string}
      const goal = await goals.archive(auth.actorId, goalId,
        (request.body as {expectedVersion: number}).expectedVersion, contextFor(request))
      return reply.send(successEnvelope({goal}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to archive goal') }
  })

  app.delete('/v1/me/goals/:goalId', {
    ...writeConfig, schema: {params: goalParams, querystring: expectedVersionQuery},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {goalId} = request.params as {goalId: string}
      await goals.remove(auth.actorId, goalId, Number((request.query as {expectedVersion: number}).expectedVersion), contextFor(request))
      return reply.send(successEnvelope({deleted: true}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to delete goal') }
  })
}
