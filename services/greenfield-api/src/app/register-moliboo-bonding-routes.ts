import type {FastifyInstance, FastifyReply} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {MolibooBondingService} from '../domains/moliboo-bonding/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'INVALID_CURSOR', 'NOT_FOUND', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

const uuidPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
const instanceParams = {
  schema: {
    params: {
      type: 'object', additionalProperties: false, required: ['instanceId'],
      properties: {instanceId: {type: 'string', pattern: uuidPattern}},
    },
  },
}

/**
 * MOLIBOO-BONDING-01. Daily care for a Personal Moliboo (migration 115)
 * and the bonding state derived from it.
 *
 * * POST /v1/me/moliboos/:instanceId/care records one care action
 *   (feed, play, groom, chat) for the current UTC day. Idempotent per
 *   day per action: a repeat returns the existing row (201 on first
 *   record, 200 on repeat). 404 when the instance does not exist, 403
 *   when it belongs to another account.
 * * GET /v1/me/moliboos/:instanceId/bonding returns the derived bonding
 *   state: current/longest streak, total care days and actions, last
 *   care date, and the bond level (1: 0–6 days, 2: 7–29, 3: 30–89,
 *   4: 90+). No level is stored; it is computed from history on read.
 * * GET /v1/me/moliboos/:instanceId/care lists care history, newest
 *   first, cursor-paginated (limit 1–50, default 20).
 *
 * All three routes require the moliboo:bonding capability (granted to
 * every standard session). Nothing here touches Genesis, certificates,
 * DNA, Marketplace or inventory state.
 */
export async function registerMolibooBondingRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  void config
  const bonding = new MolibooBondingService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})

  app.post('/v1/me/moliboos/:instanceId/care', write({
    ...instanceParams,
    schema: {
      ...instanceParams.schema,
      body: {
        type: 'object', additionalProperties: false, required: ['action'],
        properties: {action: {type: 'string', enum: ['feed', 'play', 'groom', 'chat']}},
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'moliboo:bonding')
    if (!auth) return
    try {
      const result = await bonding.recordCare(auth.accountId, (request.params as any)?.instanceId, (request.body as any) ?? {})
      return reply.code(result.created ? 201 : 200).send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to record care')
    }
  })

  app.get('/v1/me/moliboos/:instanceId/bonding', read(instanceParams), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'moliboo:bonding')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await bonding.getBonding(auth.accountId, (request.params as any)?.instanceId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load bonding')
    }
  })

  app.get('/v1/me/moliboos/:instanceId/care', read({
    ...instanceParams,
    schema: {
      ...instanceParams.schema,
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          cursor: {type: 'string', maxLength: 512},
          limit: {type: 'integer', minimum: 1, maximum: 50, default: 20},
        },
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'moliboo:bonding')
    if (!auth) return
    try {
      return reply.send(successEnvelope(
        await bonding.listCare(auth.accountId, (request.params as any)?.instanceId, (request.query as any) ?? {}), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load care history')
    }
  })
}
