/**
 * Doors, Trust Ladder and Repair routes (migration 187), under
 * /v1/me/moliboo. Bearer-session auth like the Kaizen routes; every
 * lookup is owner-scoped and foreign resources answer 404.
 */
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {GreenfieldSessionService} from '../../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../../transport/envelope.js'
import {MolibooCoreError, MolibooCoreService} from './service.js'

type RouteConfig = Record<string, unknown>
const idParam = {type: 'string', minLength: 1, maxLength: 200}

export async function registerMolibooCoreRoutes(
  app: FastifyInstance, db: ModulaDb, sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: RouteConfig; writeConfig: RouteConfig},
  config?: Pick<AppConfig, 'environment' | 'moduleAllowUntrustedDevelopmentReleases'>,
): Promise<void> {
  const core = new MolibooCoreService(db, config)
  const handle = async (request: FastifyRequest, reply: FastifyReply,
    run: (accountId: string) => Promise<unknown>, status = 200) => {
    const auth = await requireAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.code(status).send(successEnvelope(await run(auth.accountId), request.id))
    } catch (error) {
      if (error instanceof MolibooCoreError) {
        return reply.code(statusForError(error.code)).send(failureEnvelope(error.code, error.message, request.id))
      }
      return reply.code(500).send(failureEnvelope('SERVER_ERROR', 'Moliboo core request failed', request.id))
    }
  }
  const param = (request: FastifyRequest, key: string) =>
    String((request.params as Record<string, unknown>)[key] ?? '')
  const body = (request: FastifyRequest) =>
    (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>

  app.get('/v1/me/moliboo/doors', routeConfig.profileConfig,
    (req, reply) => handle(req, reply, a => core.getDoors(a)))
  app.put('/v1/me/moliboo/doors/:domain', {
    ...routeConfig.writeConfig,
    schema: {params: {type: 'object', additionalProperties: false, required: ['domain'],
        properties: {domain: idParam}},
      body: {type: 'object', additionalProperties: false, required: ['state'],
        properties: {state: {type: 'string', enum: ['open', 'ask_first', 'never']}}}},
  }, (req, reply) => handle(req, reply, a => core.putDoor(a, param(req, 'domain'), body(req).state)))
  // POST, not GET: asking is audited, so it is not a safe read.
  app.post('/v1/me/moliboo/doors/evaluate', {
    ...routeConfig.writeConfig,
    schema: {body: {type: 'object', additionalProperties: false, required: ['purpose'],
      properties: {purpose: {type: 'string', enum: ['greeting', 'proactive', 'retrieval']},
        domains: {type: 'array', maxItems: 3, items: {type: 'string'}}}}},
  }, (req, reply) => handle(req, reply, a => core.evaluateDoors(a, body(req))))
  app.get('/v1/me/moliboo/audit', routeConfig.profileConfig,
    (req, reply) => handle(req, reply, a => core.listAudit(a, (req.query as Record<string, unknown>)?.limit)))

  app.get('/v1/me/moliboo/trust', routeConfig.profileConfig,
    (req, reply) => handle(req, reply, a => core.listTrust(a)))
  app.put('/v1/me/moliboo/trust/:moduleId', {
    ...routeConfig.writeConfig,
    schema: {params: {type: 'object', additionalProperties: false, required: ['moduleId'],
        properties: {moduleId: idParam}},
      body: {type: 'object', additionalProperties: false, required: ['level'],
        properties: {level: {type: 'string'}}}},
  }, (req, reply) => handle(req, reply, a => core.putTrust(a, param(req, 'moduleId'), body(req).level)))
  app.delete('/v1/me/moliboo/trust/:moduleId', routeConfig.writeConfig,
    (req, reply) => handle(req, reply, a => core.clearTrust(a, param(req, 'moduleId'))))
  app.post('/v1/me/moliboo/prevention-rules/:ruleId/revoke', routeConfig.writeConfig,
    (req, reply) => handle(req, reply, a => core.revokePrevention(a, param(req, 'ruleId'))))

  app.get('/v1/me/moliboo/drafts', routeConfig.profileConfig,
    (req, reply) => handle(req, reply, a => core.listDrafts(a)))
  app.post('/v1/me/moliboo/drafts/:draftId/apply', routeConfig.writeConfig,
    (req, reply) => handle(req, reply, a => core.resolveDraft(a, param(req, 'draftId'), 'apply')))
  app.post('/v1/me/moliboo/drafts/:draftId/discard', routeConfig.writeConfig,
    (req, reply) => handle(req, reply, a => core.resolveDraft(a, param(req, 'draftId'), 'discard')))

  app.get('/v1/me/moliboo/repairs', routeConfig.profileConfig,
    (req, reply) => handle(req, reply, a => core.listRepairs(a)))
  app.post('/v1/me/moliboo/repairs', {
    ...routeConfig.writeConfig,
    schema: {body: {type: 'object', additionalProperties: false, required: ['executionId'],
      properties: {executionId: idParam, note: {type: 'string', maxLength: 500}}}},
  }, (req, reply) => handle(req, reply, a => core.createRepair(a, body(req)), 201))
  app.post('/v1/me/moliboo/repairs/:repairId/undo', routeConfig.writeConfig,
    (req, reply) => handle(req, reply, a => core.undoRepair(a, param(req, 'repairId'))))
  app.post('/v1/me/moliboo/repairs/:repairId/prevention', {
    ...routeConfig.writeConfig,
    schema: {body: {type: 'object', additionalProperties: false, required: ['prevention'],
      properties: {prevention: {type: 'string',
        enum: ['block_capability', 'demote_to_observe', 'demote_to_draft', 'none']}}}},
  }, (req, reply) => handle(req, reply, a => core.preventRepair(a, param(req, 'repairId'), body(req).prevention)))
}

async function requireAuth(request: FastifyRequest, reply: FastifyReply, sessions: GreenfieldSessionService) {
  const raw = request.headers.authorization
  const header = Array.isArray(raw) ? raw[0] : raw
  const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
  if (!auth) reply.code(statusForError('UNAUTHENTICATED')).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
  return auth
}
