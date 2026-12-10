/**
 * HTTP routes for Ledger privacy erasure (migration 179).
 *
 * Registered unconditionally so atlas capture sees the real route table;
 * while MODULA_INTELLIGENCE_LEDGER_PRIVACY_ENABLED is off (the default)
 * both routes answer CAPABILITY_DISABLED. The flag gates creating and
 * inspecting tombstones only: read redaction for an existing tombstone is
 * never behind a flag, because turning a feature off must not un-redact a
 * person's content.
 */
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {ModulaDb} from '../../database/client.js'
import type {GreenfieldSessionService} from '../../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../../transport/envelope.js'
import {IntelligenceLedgerPrivacyService, LedgerPrivacyError} from './service.js'

type RouteConfig = Record<string, unknown>

const params = {
  type: 'object', additionalProperties: false, required: ['missionId'],
  properties: {missionId: {type: 'string', minLength: 1, maxLength: 200}},
}

export async function registerIntelligenceLedgerPrivacyRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: RouteConfig; writeConfig: RouteConfig},
  options: {enabled: boolean},
): Promise<void> {
  const privacy = new IntelligenceLedgerPrivacyService(db)

  async function guard(request: FastifyRequest, reply: FastifyReply) {
    if (!options.enabled) {
      reply.code(statusForError('CAPABILITY_DISABLED'))
        .send(failureEnvelope('CAPABILITY_DISABLED', 'Intelligence ledger privacy is disabled', request.id))
      return null
    }
    return requireGreenfieldAuth(request, reply, sessions)
  }

  const run = (
    handler: (accountId: string, request: FastifyRequest) => Promise<unknown>,
  ) => async (request: FastifyRequest, reply: FastifyReply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await handler(auth.accountId, request), request.id))
    } catch (error) { return sendError(reply, error, request.id) }
  }

  app.post('/v1/intelligence/missions/:missionId/erasure',
    {...routeConfig.writeConfig, schema: {params}},
    run((a, r) => privacy.erase(a, param(r), r.body)))
  app.get('/v1/intelligence/missions/:missionId/erasure',
    {...routeConfig.profileConfig, schema: {params}},
    run((a, r) => privacy.erasure(a, param(r))))
}

async function requireGreenfieldAuth(request: FastifyRequest, reply: FastifyReply, sessions: GreenfieldSessionService) {
  const raw = request.headers.authorization
  const header = Array.isArray(raw) ? raw[0] : raw
  const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
  if (!auth) reply.code(statusForError('UNAUTHENTICATED')).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
  return auth
}

function sendError(reply: FastifyReply, error: unknown, requestId: string) {
  if (error instanceof LedgerPrivacyError) {
    return reply.code(statusForError(error.code)).send(failureEnvelope(error.code, error.message, requestId, {
      details: {reasonCode: error.reasonCode},
    }))
  }
  return reply.code(500).send(failureEnvelope('SERVER_ERROR', 'Intelligence ledger privacy request failed', requestId))
}

function param(request: FastifyRequest): string {
  return String((request.params as Record<string, unknown>).missionId ?? '')
}
