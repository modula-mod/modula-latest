import {IntelligenceError, type IntelligenceErrorCode} from '@modula/intelligence-contracts'
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import type {AppConfig} from '../config/index.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {createGreenfieldCancelRuntime, sessionPrincipal} from './mission-cancel.js'
import {GaiaMemoryService, isGaiaMemoryKind} from './gaia-memory.js'
import {GaiaQueryService} from './gaia-query-service.js'
import {installGovernedModelPlanner} from './mission-runtime-binding.js'
import {createGatewayModelCompletionPort} from './model-completion-port.js'
import {GovernedIntelligenceService} from './service.js'
import {IntelligenceControlService} from './control.js'

type RouteConfig = Record<string, unknown>

export async function registerIntelligenceRoutes(app: FastifyInstance, db: ModulaDb, sessions: GreenfieldSessionService, routeConfig: {profileConfig: RouteConfig; writeConfig: RouteConfig}, config?: AppConfig) {
  // Model-backed GAIA planning is installed at registration, when the full
  // app config (and therefore the AI gateway's own config) is in hand. The
  // shared mission runtime reads the installation at plan time.
  if (config?.intelligence?.modelPlannerEnabled) {
    installGovernedModelPlanner(db, {enabled: true, createPort: onTrace => createGatewayModelCompletionPort(db, config, onTrace)})
  }
  const intelligence = new GovernedIntelligenceService(db, config)
  const gaiaQuery = new GaiaQueryService(db, config)
  const gaiaMemory = new GaiaMemoryService(db)
  const cancelRuntime = createGreenfieldCancelRuntime(db)
  const control = new IntelligenceControlService(db, (accountId, missionId) => cancelRuntime.cancel(sessionPrincipal(accountId), missionId))

  // The GAIA query loop: one message, one governed mission, and the
  // projection of its record. Confirmation/execution of anything it
  // proposes stays on the mission approvals/execute endpoints below.
  app.post('/v1/intelligence/gaia/query', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const body = record(request.body)
      const message = typeof body.message === 'string' ? body.message : ''
      const contextSource = typeof body.contextSource === 'string' ? body.contextSource : undefined
      return reply.send(successEnvelope(await gaiaQuery.query(auth.accountId, {message, contextSource}), request.id))
    } catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  // GAIA memory (port slice 3): owner-scoped, DB-backed. The Python
  // fork's /tmp JSON files become these rows; nothing is shared across
  // accounts and nothing survives only in process memory.
  app.get('/v1/intelligence/gaia/memory', async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const kindParam = (request.query as {kind?: unknown} | undefined)?.kind
      if (kindParam !== undefined && !isGaiaMemoryKind(kindParam)) throw new IntelligenceError('INVALID_ACTION_SCHEMA', 'kind must be short_term or long_term.')
      return reply.send(successEnvelope({items: await gaiaMemory.list(auth.accountId, isGaiaMemoryKind(kindParam) ? kindParam : undefined)}, request.id))
    } catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/gaia/memory/:kind/:key', async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const {kind, key} = request.params as {kind: string; key: string}
      if (!isGaiaMemoryKind(kind)) throw new IntelligenceError('INVALID_ACTION_SCHEMA', 'kind must be short_term or long_term.')
      const item = await gaiaMemory.recall(auth.accountId, kind, key)
      if (!item) throw new IntelligenceError('GAIA_MEMORY_NOT_FOUND', 'No GAIA memory with that kind and key.')
      return reply.send(successEnvelope(item, request.id))
    } catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.put('/v1/intelligence/gaia/memory/:kind/:key', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const {kind, key} = request.params as {kind: string; key: string}
      if (!isGaiaMemoryKind(kind)) throw new IntelligenceError('INVALID_ACTION_SCHEMA', 'kind must be short_term or long_term.')
      const body = record(request.body)
      const missionId = typeof body.missionId === 'string' ? body.missionId : undefined
      return reply.send(successEnvelope(await gaiaMemory.remember(auth.accountId, kind, key, body.value, missionId), request.id))
    } catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.delete('/v1/intelligence/gaia/memory/:kind/:key', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const {kind, key} = request.params as {kind: string; key: string}
      if (!isGaiaMemoryKind(kind)) throw new IntelligenceError('INVALID_ACTION_SCHEMA', 'kind must be short_term or long_term.')
      const deleted = await gaiaMemory.forget(auth.accountId, kind, key)
      if (!deleted) throw new IntelligenceError('GAIA_MEMORY_NOT_FOUND', 'No GAIA memory with that kind and key.')
      return reply.send(successEnvelope({deleted: true, kind, key}, request.id))
    } catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.post('/v1/intelligence/missions', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const body = record(request.body)
      return reply.code(201).send(successEnvelope(await intelligence.createMission(auth.accountId, {objective: body.objective, workspaceId: body.workspaceId, objectiveId: body.objectiveId, grantId: body.grantId, correlationId: request.id}), request.id))
    } catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/missions', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const query = request.query as {status?: unknown; limit?: unknown; cursor?: unknown}
      // No query params: the historical bare-array shape, unchanged.
      // Any of status/limit/cursor opts into the paginated shape
      // {items, nextCursor, limit, total} for the native missions list.
      if (query.status !== undefined || query.limit !== undefined || query.cursor !== undefined) {
        return reply.send(successEnvelope(await intelligence.listMissionsPage(auth.accountId, query), request.id))
      }
      return reply.send(successEnvelope(await intelligence.listMissions(auth.accountId), request.id))
    } catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  // Cross-mission approvals queue for the native approvals screen.
  // Always paginated ({items, nextCursor, limit, total}); `status`
  // defaults to pending. Each item carries its mission and proposal so
  // the queue renders from this one call — no per-mission fan-out.
  app.get('/v1/intelligence/approvals', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const query = request.query as {status?: unknown; limit?: unknown; cursor?: unknown}
      return reply.send(successEnvelope(await intelligence.approvalsQueue(auth.accountId, query), request.id))
    } catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/missions/:missionId', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await intelligence.detail(auth.accountId, param(request, 'missionId')), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.post('/v1/intelligence/missions/:missionId/start', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await intelligence.start(auth.accountId, param(request, 'missionId')), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.post('/v1/intelligence/missions/:missionId/cancel', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await intelligence.redactIfErased(await cancelRuntime.cancel(sessionPrincipal(auth.accountId), param(request, 'missionId'))), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/missions/:missionId/ledger', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const query = request.query as {limit?: unknown; cursor?: unknown; order?: unknown}
      // No query params: the historical bare-array shape (chronological),
      // unchanged. Any of limit/cursor/order opts into the paginated shape
      // {items, nextCursor, limit, total} for the native Ledger view.
      if (query.limit !== undefined || query.cursor !== undefined || query.order !== undefined) {
        return reply.send(successEnvelope(await intelligence.ledgerPage(auth.accountId, param(request, 'missionId'), query), request.id))
      }
      return reply.send(successEnvelope(await intelligence.ledger(auth.accountId, param(request, 'missionId')), request.id))
    } catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/missions/:missionId/decisions', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await intelligence.decisions(auth.accountId, param(request, 'missionId')), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/missions/:missionId/plan-claims', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await intelligence.planClaims(auth.accountId, param(request, 'missionId')), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/missions/:missionId/approvals', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await intelligence.approvals(auth.accountId, param(request, 'missionId')), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/missions/:missionId/evidence', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await intelligence.evidence(auth.accountId, param(request, 'missionId')), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.post('/v1/intelligence/missions/:missionId/approvals/:approvalId/approve', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await intelligence.approve(auth.accountId, param(request, 'missionId'), param(request, 'approvalId')), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.post('/v1/intelligence/missions/:missionId/approvals/:approvalId/reject', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await intelligence.reject(auth.accountId, param(request, 'missionId'), param(request, 'approvalId')), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.post('/v1/intelligence/missions/:missionId/proposals/:proposalId/execute', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await intelligence.execute(auth.accountId, param(request, 'missionId'), param(request, 'proposalId')), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  // Stop ladder (find 478). Stop this is the cancel route above; these are
  // Steer (draft only, honestly), Answer now, and Pause/Resume everything.
  // No check-in preference: nothing emits check-ins, and approvals are
  // never weakened by any of this.
  app.post('/v1/intelligence/missions/:missionId/steer', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await control.steer(auth.accountId, param(request, 'missionId'), record(request.body)), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.post('/v1/intelligence/missions/:missionId/answer-now', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await control.answerNow(auth.accountId, param(request, 'missionId')), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/dispatch-control', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await control.status(auth.accountId), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.post('/v1/intelligence/pause-everything', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await control.pauseEverything(auth.accountId), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })

  app.post('/v1/intelligence/resume-everything', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try { return reply.send(successEnvelope(await control.resumeEverything(auth.accountId), request.id)) }
    catch (error) { return sendIntelligenceError(reply, error, request.id) }
  })
}

async function requireGreenfieldAuth(request: FastifyRequest, reply: FastifyReply, sessions: GreenfieldSessionService) {
  const raw = request.headers.authorization
  const header = Array.isArray(raw) ? raw[0] : raw
  const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
  if (!auth) reply.code(statusForError('UNAUTHENTICATED')).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
  return auth
}

function sendIntelligenceError(reply: FastifyReply, error: unknown, requestId: string) {
  if (error instanceof IntelligenceError) {
    return reply.code(statusForIntelligenceError(error.code)).send(failureEnvelope(error.code, error.message, requestId, {details: error.details}))
  }
  return reply.code(500).send(failureEnvelope('SERVER_ERROR', 'Governed intelligence request failed', requestId))
}

function statusForIntelligenceError(code: IntelligenceErrorCode): number {
  if (code === 'MISSION_NOT_FOUND' || code === 'GAIA_MEMORY_NOT_FOUND') return 404
  if (code === 'MISSION_ACCESS_DENIED' || code === 'CAPABILITY_DENIED' || code === 'PERMISSION_DENIED' || code === 'AKI_DENIED' || code === 'GOVERNOR_BLOCKED') return 403
  if (code === 'INVALID_MISSION_STATE' || code === 'APPROVAL_REQUIRED' || code === 'APPROVAL_REJECTED' || code === 'EXECUTION_ALREADY_COMPLETED') return 409
  if (code === 'INVALID_ACTION_SCHEMA' || code === 'CAPABILITY_UNKNOWN' || code === 'AKI_ABSTAINED') return 400
  return 500
}

function param(request: FastifyRequest, key: string): string { return String((request.params as Record<string, unknown>)[key] ?? '') }
function record(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }
