import type {FastifyInstance, FastifyReply} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {MolibooCelebrationService} from '../domains/moliboo-celebrations/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

/**
 * MOLIBOO-CELEBRATIONS-01 (S6a). Celebration events for the Moliboo
 * Presence programme, over the shared event log (migration 083).
 *
 * * POST /v1/me/moliboo/events records one celebration event.
 *   Requires 'profile:customize'. Idempotent per (account,
 *   idempotencyKey): 201 on first record, 200 on replay with the
 *   original row. The service-layer fence requires eventType AND
 *   idempotencyKey to start with "celebration:" — this endpoint cannot
 *   write care/skill/game events into the shared table.
 * * GET /v1/me/moliboo/events lists the caller's celebration events,
 *   newest first. Requires 'social:read'. The celebration:% filter is
 *   applied server-side; no query parameter can widen it, so game
 *   events (care, skill_use, ...) never leak through this route.
 *
 * The account always comes from the auth context, never the body.
 * Additive only: no migration, no changes to existing Moliboo routes.
 */
export async function registerMolibooCelebrationRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  void config
  const celebrations = new MolibooCelebrationService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})

  app.post('/v1/me/moliboo/events', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['eventType', 'idempotencyKey'],
        properties: {
          eventType: {type: 'string', minLength: 1, maxLength: 128},
          characterId: {type: ['string', 'null'], maxLength: 96},
          detail: {type: 'object', additionalProperties: true},
          idempotencyKey: {type: 'string', minLength: 1, maxLength: 128},
        },
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'profile:customize')
    if (!auth) return
    try {
      const result = await celebrations.recordCelebration(auth.accountId, (request.body as any) ?? {})
      return reply.code(result.created ? 201 : 200).send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to record celebration event')
    }
  })

  app.get('/v1/me/moliboo/events', read({
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          limit: {type: 'integer', minimum: 1, maximum: 50, default: 50},
        },
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(
        await celebrations.listCelebrations(auth.accountId, (request.query as any) ?? {}), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load celebration events')
    }
  })
}
