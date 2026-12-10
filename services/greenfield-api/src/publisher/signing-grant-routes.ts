import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {requireStepUp} from '../auth/step-up/http.js'
import {PublisherSigningGrantService} from './signing-grant-service.js'

/** Administrative grant history and fixed-operation transitions for sign.modula.digital. */
export async function registerSigningGrantRoutes(
  app: FastifyInstance, db: ModulaDb, config: AppConfig, sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: Record<string, unknown>; writeConfig: Record<string, unknown>},
) {
  const service = new PublisherSigningGrantService(db, config)
  const action = (handler: (accountId: string, request: any) => Promise<unknown>, created = false, sensitive = false) => async (request: any, reply: any) => {
    const header = request.headers.authorization
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const auth = token ? await sessions.resolveAccess(token) : null
    if (!auth) return reply.code(401).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
    if (sensitive && !requireStepUp('signing_authorization_admin', auth, reply, request.id)) return
    try { return reply.code(created ? 201 : 200).send(successEnvelope(await handler(auth.accountId, request), request.id)) }
    catch (error: any) {
      const code = ['VALIDATION_FAILED', 'FORBIDDEN', 'CONFLICT', 'NOT_FOUND', 'CAPABILITY_UNAVAILABLE'].includes(error?.code)
        ? error.code : 'SERVER_ERROR'
      return reply.code(statusForError(code)).send(failureEnvelope(code,
        code === 'SERVER_ERROR' ? 'Signing authorization operation failed' : error.message, request.id))
    }
  }

  app.get('/v1/admin/signing/grants', routeConfig.profileConfig,
    action((accountId, request) => service.list(accountId, String(request.query?.publisherId ?? ''))))
  app.post('/v1/admin/signing/grants', routeConfig.writeConfig,
    action((accountId, request) => service.issue(accountId, request.body ?? {}), true, true))
  app.post('/v1/admin/signing/grants/:grantId/suspend', routeConfig.writeConfig,
    action((accountId, request) => service.change(accountId, String(request.params.grantId), 'SUSPEND', request.body?.reason), false, true))
  app.post('/v1/admin/signing/grants/:grantId/resume', routeConfig.writeConfig,
    action((accountId, request) => service.change(accountId, String(request.params.grantId), 'RESUME', request.body?.reason), false, true))
  app.post('/v1/admin/signing/grants/:grantId/revoke', routeConfig.writeConfig,
    action((accountId, request) => service.change(accountId, String(request.params.grantId), 'REVOKE', request.body?.reason), false, true))
}
