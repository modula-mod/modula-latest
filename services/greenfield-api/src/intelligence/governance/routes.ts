/**
 * HTTP routes for persistent objectives and autonomy grants.
 *
 * Routes are registered unconditionally so atlas capture sees the real route
 * table; while MODULA_INTELLIGENCE_GOVERNANCE_ENABLED is off (the default)
 * every route here answers CAPABILITY_DISABLED. The flag covers these routes
 * and mission citations only: tier classification in the mission path is a
 * safety improvement, not a feature flag. Auth is the same Bearer-session
 * check the other intelligence routes use, and closed request shapes are
 * enforced in code (validate.ts).
 */
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {ModulaDb} from '../../database/client.js'
import type {GreenfieldSessionService} from '../../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../../transport/envelope.js'
import {IntelligenceGovernanceService} from './service.js'
import {GovernanceError} from './validate.js'

type RouteConfig = Record<string, unknown>

const uuidParam = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const params = (key: string) => ({
  type: 'object', additionalProperties: false, required: [key],
  properties: {[key]: uuidParam},
})

export async function registerIntelligenceGovernanceRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: RouteConfig; writeConfig: RouteConfig},
  options: {enabled: boolean},
): Promise<void> {
  const governance = new IntelligenceGovernanceService(db)

  async function guard(request: FastifyRequest, reply: FastifyReply) {
    if (!options.enabled) {
      reply.code(statusForError('CAPABILITY_DISABLED'))
        .send(failureEnvelope('CAPABILITY_DISABLED', 'Intelligence governance is disabled', request.id))
      return null
    }
    return requireGreenfieldAuth(request, reply, sessions)
  }

  const run = (
    code: number,
    handler: (accountId: string, request: FastifyRequest) => Promise<unknown>,
  ) => async (request: FastifyRequest, reply: FastifyReply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.code(code).send(successEnvelope(await handler(auth.accountId, request), request.id))
    } catch (error) { return sendGovernanceError(reply, error, request.id) }
  }

  app.post('/v1/intelligence/objectives', routeConfig.writeConfig,
    run(201, (a, r) => governance.createObjective(a, r.body)))
  app.get('/v1/intelligence/objectives', routeConfig.profileConfig,
    run(200, (a, r) => governance.listObjectives(a, query(r))))
  app.get('/v1/intelligence/objectives/:objectiveId',
    {...routeConfig.profileConfig, schema: {params: params('objectiveId')}},
    run(200, (a, r) => governance.getObjective(a, param(r, 'objectiveId'))))
  app.patch('/v1/intelligence/objectives/:objectiveId',
    {...routeConfig.writeConfig, schema: {params: params('objectiveId')}},
    run(200, (a, r) => governance.patchObjective(a, param(r, 'objectiveId'), r.body)))
  app.post('/v1/intelligence/autonomy-grants', routeConfig.writeConfig,
    run(201, (a, r) => governance.createGrant(a, r.body)))
  app.get('/v1/intelligence/autonomy-grants', routeConfig.profileConfig,
    run(200, (a, r) => governance.listGrants(a, query(r))))
  app.post('/v1/intelligence/autonomy-grants/:grantId/revoke',
    {...routeConfig.writeConfig, schema: {params: params('grantId')}},
    run(200, (a, r) => governance.revokeGrant(a, param(r, 'grantId'), r.body)))
}

async function requireGreenfieldAuth(request: FastifyRequest, reply: FastifyReply, sessions: GreenfieldSessionService) {
  const raw = request.headers.authorization
  const header = Array.isArray(raw) ? raw[0] : raw
  const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
  if (!auth) reply.code(statusForError('UNAUTHENTICATED')).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
  return auth
}

function sendGovernanceError(reply: FastifyReply, error: unknown, requestId: string) {
  if (error instanceof GovernanceError) {
    return reply.code(statusForError(error.code)).send(failureEnvelope(error.code, error.message, requestId, {
      details: {reasonCode: error.reasonCode, ...error.details},
    }))
  }
  return reply.code(500).send(failureEnvelope('SERVER_ERROR', 'Intelligence governance request failed', requestId))
}

function param(request: FastifyRequest, key: string): string {
  return String((request.params as Record<string, unknown>)[key] ?? '')
}

function query(request: FastifyRequest): Record<string, unknown> {
  const value = request.query
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
