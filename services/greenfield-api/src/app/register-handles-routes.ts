import type {FastifyInstance, FastifyReply} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {HandleMarketplaceService} from '../accounts/handle-marketplace-service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

type RateConfig = Record<string, unknown>

const handleParams = {
  type: 'object', additionalProperties: false, required: ['handle'],
  properties: {handle: {type: 'string', minLength: 1, maxLength: 64}},
}

function sendError(reply: FastifyReply, code: any, message: string, requestId: string, details?: Record<string, unknown>) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId, details ? {details} : undefined))
}

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = (error as {code?: string})?.code
  if (code === 'RATE_LIMITED') {
    const seconds = (error as {retryAfterSeconds?: number}).retryAfterSeconds
    if (typeof seconds === 'number' && Number.isFinite(seconds)) {
      reply.header('Retry-After', String(Math.max(1, Math.ceil(seconds))))
    }
    return sendError(reply, code, (error as Error).message || fallback, requestId)
  }
  // Deliberately no NOT_FOUND: no Handles route ever answers an
  // envelope 404 for a handle state (native #605 pinned), so a 404
  // can only mean the route is not on that server build.
  if (['VALIDATION_FAILED', 'FORBIDDEN', 'CONFLICT', 'WATCHLIST_FULL', 'UNAUTHENTICATED'].includes(code ?? '')) {
    const details = (error as {details?: Record<string, unknown>})?.details
    return sendError(reply, code, (error as Error).message || fallback, requestId, details)
  }
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

/**
 * Handles v1 routes (design 2.5; migration 181). All signed-in, one
 * exact handle per request: no bulk, no prefix, no suggestions, no
 * browsing, and nothing that implies buying or selling. The check is a
 * POST so searched names do not sit in URLs, logs or proxies. Claiming
 * is the existing POST /v1/accounts/me/handle (now step-up, cooldown,
 * locked re-resolve) — there is no new claim, reservation or hold path.
 *
 * The durable per-account/day/IP limits live in the service and cover
 * the check AND the watchlist PUT (both resolve an arbitrary handle).
 * Those two routes therefore carry a coarse in-memory config ABOVE the
 * durable limits, so the durable limiter is the one that governs: the
 * 30/min-per-IP write config pre-empted the designed 60/min durable IP
 * backstop and made two people behind one NAT share one person's
 * minute. DELETE resolves nothing and keeps the write config.
 *
 * Pinned contract (native #605): every answer is the standard envelope
 * with NON-NULL data, PUT/DELETE watchlist included; invalid check is
 * 200 status invalid; no envelope 404 for any handle state; cap is
 * 409 WATCHLIST_FULL; cooldown (accounts route) 409
 * HANDLE_CHANGE_COOLDOWN; check/watchlist shapes exactly design 2.5.
 */
export async function registerHandlesRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; handleCheckConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  const handles = new HandleMarketplaceService(db)
  const {profileConfig, writeConfig, handleCheckConfig, mutationsAllowed} = options
  const mutationGate = (reply: FastifyReply, requestId: string) => {
    if (mutationsAllowed) return true
    sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', requestId)
    return false
  }

  app.post('/v1/handles/check', {
    ...handleCheckConfig,
    schema: {body: {
      type: 'object', additionalProperties: false, required: ['handle'],
      properties: {handle: {type: 'string', maxLength: 64}},
    }},
  }, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {handle} = request.body as {handle: string}
      return reply.send(successEnvelope(await handles.check(auth.accountId, handle, request.ip ?? null), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to check that handle') }
  })

  app.get('/v1/me/handle-watchlist', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await handles.watchlist(auth.accountId), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load your watchlist') }
  })

  app.put('/v1/me/handle-watchlist/:handle', {...handleCheckConfig, schema: {params: handleParams}}, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {handle} = request.params as {handle: string}
      return reply.send(successEnvelope(await handles.watch(auth.accountId, handle, request.ip ?? null), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to watch that handle') }
  })

  app.delete('/v1/me/handle-watchlist/:handle', {...writeConfig, schema: {params: handleParams}}, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {handle} = request.params as {handle: string}
      return reply.send(successEnvelope(await handles.unwatch(auth.accountId, handle), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to unwatch that handle') }
  })
}
