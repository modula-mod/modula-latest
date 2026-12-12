import type {FastifyInstance, FastifyReply} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {TrustService} from '../domains/trust/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

type RateConfig = Record<string, unknown>

const idParams = {type: 'object', additionalProperties: false, required: ['introductionId'],
  properties: {introductionId: {type: 'string', minLength: 1, maxLength: 64}}}
const handleParams = {type: 'object', additionalProperties: false, required: ['handle'],
  properties: {handle: {type: 'string', minLength: 1, maxLength: 64}}}

function sendError(reply: FastifyReply, code: any, message: string, requestId: string) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId))
}

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = (error as {code?: string})?.code
  if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'RATE_LIMITED', 'UNAUTHENTICATED'].includes(code ?? '')) {
    return sendError(reply, code, (error as Error).message || fallback, requestId)
  }
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

/**
 * Trust routes (Matei's ideas 2026-12-12, Modula 14 + 15; migration
 * 187 provisional). Personal actor only — the acting-actor header is
 * never read, so a page cannot introduce people or answer for one.
 * `social:read` is the gate, as on the neighbouring personal routes;
 * no new capability is minted.
 *
 * Introductions are a consent record only: no route here creates a
 * follow, a conversation or a message. Trust receipts are derived at
 * read time and carry no score.
 */
export async function registerTrustRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  const trust = new TrustService(db)
  const {profileConfig, writeConfig, mutationsAllowed} = options
  const mutationGate = (reply: FastifyReply, requestId: string) => {
    if (mutationsAllowed) return true
    sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', requestId)
    return false
  }

  app.post('/v1/me/introductions', {
    ...writeConfig,
    schema: {body: {type: 'object', additionalProperties: false,
      required: ['firstHandle', 'secondHandle'],
      properties: {
        firstHandle: {type: 'string', minLength: 1, maxLength: 64},
        secondHandle: {type: 'string', minLength: 1, maxLength: 64},
        note: {type: ['string', 'null'], maxLength: 280},
      }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const introduction = await trust.createIntroduction(auth.actorId, (request.body ?? {}) as Record<string, unknown>)
      return reply.code(201).send(successEnvelope({introduction}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to make that introduction') }
  })

  app.get('/v1/me/introductions', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope({introductions: await trust.listIntroductions(auth.actorId)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load introductions') }
  })

  app.post('/v1/me/introductions/:introductionId/accept', {
    ...writeConfig, schema: {params: idParams},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {introductionId} = request.params as {introductionId: string}
      return reply.send(successEnvelope({introduction: await trust.decide(auth.actorId, introductionId, 'accepted')}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to answer that introduction') }
  })

  app.post('/v1/me/introductions/:introductionId/decline', {
    ...writeConfig, schema: {params: idParams},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {introductionId} = request.params as {introductionId: string}
      return reply.send(successEnvelope({introduction: await trust.decide(auth.actorId, introductionId, 'declined')}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to answer that introduction') }
  })

  app.post('/v1/me/introductions/:introductionId/cancel', {
    ...writeConfig, schema: {params: idParams},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {introductionId} = request.params as {introductionId: string}
      return reply.send(successEnvelope({introduction: await trust.cancel(auth.actorId, introductionId)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to cancel that introduction') }
  })

  app.get('/v1/profiles/:handle/trust-receipts', {...profileConfig, schema: {params: handleParams}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {handle} = request.params as {handle: string}
      return reply.send(successEnvelope(await trust.trustReceipts(auth.actorId, handle), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load trust receipts') }
  })
}
