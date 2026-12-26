/**
 * HTTP routes for intelligence knowledge: claims, evidence, Claims Graph
 * relations and the AKI lifecycle, under /v1/intelligence/knowledge.
 *
 * Routes are registered unconditionally so atlas capture sees the real route
 * table; while MODULA_INTELLIGENCE_KNOWLEDGE_ENABLED is off (the default)
 * every route answers CAPABILITY_DISABLED. Auth is the same Bearer-session
 * check the other intelligence routes use. Closed request shapes are
 * enforced in code (validate.ts), not by AJV alone.
 */
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {ModulaDb} from '../../database/client.js'
import type {GreenfieldSessionService} from '../../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../../transport/envelope.js'
import {AkiClaimPipelineService} from './pipeline.js'
import {IntelligenceKnowledgeService} from './service.js'
import {KnowledgeError} from './validate.js'

type RouteConfig = Record<string, unknown>

const uuidParam = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const claimParams = {
  type: 'object', additionalProperties: false, required: ['claimId'],
  properties: {claimId: uuidParam},
}

export async function registerIntelligenceKnowledgeRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: RouteConfig; writeConfig: RouteConfig},
  options: {enabled: boolean},
): Promise<void> {
  const knowledge = new IntelligenceKnowledgeService(db)
  const pipeline = new AkiClaimPipelineService(db)

  async function guard(request: FastifyRequest, reply: FastifyReply) {
    if (!options.enabled) {
      reply.code(statusForError('CAPABILITY_DISABLED'))
        .send(failureEnvelope('CAPABILITY_DISABLED', 'Intelligence knowledge is disabled', request.id))
      return null
    }
    return requireGreenfieldAuth(request, reply, sessions)
  }

  // AKI claim pipeline (port slice 4): text -> decomposed claims ->
  // deterministic AKI assessment -> persisted proof artifact (the run).
  app.post('/v1/intelligence/knowledge/pipeline', routeConfig.writeConfig, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.code(201).send(successEnvelope(await pipeline.run(auth.accountId, request.body), request.id))
    } catch (error) { return sendKnowledgeError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/knowledge/pipeline', routeConfig.profileConfig, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await pipeline.listRuns(auth.accountId), request.id))
    } catch (error) { return sendKnowledgeError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/knowledge/pipeline/:runId', {...routeConfig.profileConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['runId'], properties: {runId: uuidParam}}}}, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await pipeline.getRun(auth.accountId, (request.params as {runId: string}).runId), request.id))
    } catch (error) { return sendKnowledgeError(reply, error, request.id) }
  })

  app.post('/v1/intelligence/knowledge/claims', routeConfig.writeConfig, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.code(201).send(successEnvelope(await knowledge.createClaim(auth.accountId, request.body), request.id))
    } catch (error) { return sendKnowledgeError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/knowledge/claims', routeConfig.profileConfig, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await knowledge.listClaims(auth.accountId, query(request)), request.id))
    } catch (error) { return sendKnowledgeError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/knowledge/claims/:claimId', {...routeConfig.profileConfig, schema: {params: claimParams}}, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await knowledge.getClaim(auth.accountId, param(request)), request.id))
    } catch (error) { return sendKnowledgeError(reply, error, request.id) }
  })

  app.delete('/v1/intelligence/knowledge/claims/:claimId', {...routeConfig.writeConfig, schema: {params: claimParams}}, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await knowledge.deleteClaim(auth.accountId, param(request)), request.id))
    } catch (error) { return sendKnowledgeError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/knowledge/claims/:claimId/events', {...routeConfig.profileConfig, schema: {params: claimParams}}, async (request, reply) => {
    const auth = await guard(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await knowledge.events(auth.accountId, param(request)), request.id))
    } catch (error) { return sendKnowledgeError(reply, error, request.id) }
  })

  const action = (run: (accountId: string, claimId: string, body: unknown) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = await guard(request, reply)
      if (!auth) return
      try {
        return reply.send(successEnvelope(await run(auth.accountId, param(request), request.body), request.id))
      } catch (error) { return sendKnowledgeError(reply, error, request.id) }
    }
  const writeClaim = {...routeConfig.writeConfig, schema: {params: claimParams}}
  app.post('/v1/intelligence/knowledge/claims/:claimId/evidence', writeClaim, action((a, c, b) => knowledge.addEvidence(a, c, b)))
  app.post('/v1/intelligence/knowledge/claims/:claimId/assess', writeClaim, action((a, c, b) => knowledge.assess(a, c, b)))
  app.post('/v1/intelligence/knowledge/claims/:claimId/validate', writeClaim, action((a, c, b) => knowledge.validate(a, c, b)))
  app.post('/v1/intelligence/knowledge/claims/:claimId/promote', writeClaim, action((a, c, b) => knowledge.promote(a, c, b)))
  app.post('/v1/intelligence/knowledge/claims/:claimId/challenge', writeClaim, action((a, c, b) => knowledge.challenge(a, c, b)))
  app.post('/v1/intelligence/knowledge/claims/:claimId/quarantine', writeClaim, action((a, c, b) => knowledge.quarantine(a, c, b)))
  app.post('/v1/intelligence/knowledge/claims/:claimId/reject', writeClaim, action((a, c, b) => knowledge.reject(a, c, b)))
  app.post('/v1/intelligence/knowledge/claims/:claimId/supersede', writeClaim, action((a, c, b) => knowledge.supersede(a, c, b)))
}

async function requireGreenfieldAuth(request: FastifyRequest, reply: FastifyReply, sessions: GreenfieldSessionService) {
  const raw = request.headers.authorization
  const header = Array.isArray(raw) ? raw[0] : raw
  const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
  if (!auth) reply.code(statusForError('UNAUTHENTICATED')).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
  return auth
}

function sendKnowledgeError(reply: FastifyReply, error: unknown, requestId: string) {
  if (error instanceof KnowledgeError) {
    return reply.code(statusForError(error.code)).send(failureEnvelope(error.code, error.message, requestId, {
      details: {reasonCode: error.reasonCode, ...error.details},
    }))
  }
  return reply.code(500).send(failureEnvelope('SERVER_ERROR', 'Intelligence knowledge request failed', requestId))
}

function param(request: FastifyRequest): string {
  return String((request.params as Record<string, unknown>).claimId ?? '')
}

function query(request: FastifyRequest): Record<string, unknown> {
  const value = request.query
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
