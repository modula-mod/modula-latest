import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {requireStepUp} from '../auth/step-up/http.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {HumanReleaseApprovalService} from './human-release-approval-service.js'

export async function registerHumanReleaseApprovalRoutes(
  app: FastifyInstance, db: ModulaDb, config: AppConfig, sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: Record<string, unknown>; writeConfig: Record<string, unknown>},
) {
  const service = new HumanReleaseApprovalService(db, config)
  const action = (handler: (accountId: string, request: any) => Promise<unknown>, sensitive = false) => async (request: any, reply: any) => {
    const header = request.headers.authorization
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const auth = token ? await sessions.resolveAccess(token) : null
    if (!auth) return reply.code(401).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
    if (sensitive && !requireStepUp('signing_authorization_admin', auth, reply, request.id)) return
    try { return reply.send(successEnvelope(await handler(auth.accountId, request), request.id)) }
    catch (error: any) {
      const code = ['VALIDATION_FAILED', 'FORBIDDEN', 'CONFLICT', 'NOT_FOUND', 'CAPABILITY_UNAVAILABLE'].includes(error?.code)
        ? error.code : 'SERVER_ERROR'
      return reply.code(statusForError(code)).send(failureEnvelope(code,
        code === 'SERVER_ERROR' ? 'Release approval operation failed' : error.message, request.id))
    }
  }
  app.get('/v1/admin/signing/approval-candidates/:jobId', routeConfig.profileConfig,
    action((accountId, request) => service.candidate(accountId, String(request.params.jobId))))
  app.post('/v1/admin/signing/approval-candidates/:jobId/approve', routeConfig.writeConfig,
    action((accountId, request) => service.approve(accountId, String(request.params.jobId), request.body ?? {}), true))
  app.post('/v1/admin/signing/approval-candidates/:jobId/invalidate', routeConfig.writeConfig,
    action((accountId, request) => service.invalidate(accountId, String(request.params.jobId), request.body?.reason), true))
}
