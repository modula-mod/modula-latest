/**
 * HTTP routes for Circuit Memory under /v1/intelligence/circuits.
 *
 * Routes are registered unconditionally so atlas capture sees the real route
 * table; while MODULA_INTELLIGENCE_CIRCUITS_ENABLED is off (the default)
 * every route answers CAPABILITY_DISABLED. Auth is the same Bearer-session
 * check the other intelligence routes use. Closed request shapes are
 * enforced in code (validate.ts), not by AJV alone. Reuse creates an
 * ordinary draft mission and never starts it.
 */
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {GreenfieldSessionService} from '../../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../../transport/envelope.js'
import {IntelligenceCircuitService} from './service.js'
import {CircuitError} from './validate.js'

type RouteConfig = Record<string, unknown>

const uuidParam = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const circuitParams = {
  type: 'object', additionalProperties: false, required: ['circuitId'],
  properties: {circuitId: uuidParam},
}

export async function registerIntelligenceCircuitRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: RouteConfig; writeConfig: RouteConfig},
  options: {enabled: boolean; config?: Pick<AppConfig, 'environment' | 'moduleAllowUntrustedDevelopmentReleases'>},
): Promise<void> {
  const circuits = new IntelligenceCircuitService(db, options.config)

  async function guard(request: FastifyRequest, reply: FastifyReply) {
    if (!options.enabled) {
      reply.code(statusForError('CAPABILITY_DISABLED'))
        .send(failureEnvelope('CAPABILITY_DISABLED', 'Circuit Memory is disabled', request.id))
      return null
    }
    return requireGreenfieldAuth(request, reply, sessions)
  }

  app.post('/v1/intelligence/circuits', routeConfig.writeConfig, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.code(201).send(successEnvelope(await circuits.createCircuit(auth.accountId, request.body), request.id))
    } catch (error) { return sendCircuitError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/circuits', routeConfig.profileConfig, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await circuits.listCircuits(auth.accountId, query(request)), request.id))
    } catch (error) { return sendCircuitError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/circuits/:circuitId', {...routeConfig.profileConfig, schema: {params: circuitParams}}, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await circuits.getCircuit(auth.accountId, param(request)), request.id))
    } catch (error) { return sendCircuitError(reply, error, request.id) }
  })

  app.delete('/v1/intelligence/circuits/:circuitId', {...routeConfig.writeConfig, schema: {params: circuitParams}}, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await circuits.deleteCircuit(auth.accountId, param(request)), request.id))
    } catch (error) { return sendCircuitError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/circuits/:circuitId/events', {...routeConfig.profileConfig, schema: {params: circuitParams}}, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await circuits.events(auth.accountId, param(request)), request.id))
    } catch (error) { return sendCircuitError(reply, error, request.id) }
  })

  const action = (run: (accountId: string, circuitId: string, body: unknown) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = await guard(request, reply)
      if (!auth) return
      try {
        return reply.send(successEnvelope(await run(auth.accountId, param(request), request.body), request.id))
      } catch (error) { return sendCircuitError(reply, error, request.id) }
    }
  const writeCircuit = {...routeConfig.writeConfig, schema: {params: circuitParams}}
  app.post('/v1/intelligence/circuits/:circuitId/revisions', writeCircuit, action((a, c, b) => circuits.addRevision(a, c, b)))
  app.post('/v1/intelligence/circuits/:circuitId/validate', writeCircuit, action((a, c, b) => circuits.validate(a, c, b)))
  app.post('/v1/intelligence/circuits/:circuitId/activate', writeCircuit, action((a, c, b) => circuits.activate(a, c, b)))
  app.post('/v1/intelligence/circuits/:circuitId/deprecate', writeCircuit, action((a, c, b) => circuits.deprecate(a, c, b)))
  app.post('/v1/intelligence/circuits/:circuitId/quarantine', writeCircuit, action((a, c, b) => circuits.quarantine(a, c, b)))
  app.post('/v1/intelligence/circuits/:circuitId/reuse', writeCircuit, action((a, c, b) => circuits.reuse(a, c, b)))
}

async function requireGreenfieldAuth(request: FastifyRequest, reply: FastifyReply, sessions: GreenfieldSessionService) {
  const raw = request.headers.authorization
  const header = Array.isArray(raw) ? raw[0] : raw
  const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
  if (!auth) reply.code(statusForError('UNAUTHENTICATED')).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
  return auth
}

function sendCircuitError(reply: FastifyReply, error: unknown, requestId: string) {
  if (error instanceof CircuitError) {
    return reply.code(statusForError(error.code)).send(failureEnvelope(error.code, error.message, requestId, {
      details: {reasonCode: error.reasonCode, ...error.details},
    }))
  }
  return reply.code(500).send(failureEnvelope('SERVER_ERROR', 'Circuit Memory request failed', requestId))
}

function param(request: FastifyRequest): string {
  return String((request.params as Record<string, unknown>).circuitId ?? '')
}

function query(request: FastifyRequest): Record<string, unknown> {
  const value = request.query
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
