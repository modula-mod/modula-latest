import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {CommunityEventQuestionsService} from '../domains/communities/event-questions.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

type RateConfig = Record<string, unknown>
const KNOWN = ['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT']

/** Find 559 routes: versioned community-event questions, host-only answers. */
export async function registerEventQuestionsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  const service = new CommunityEventQuestionsService(db)
  const {profileConfig, writeConfig, mutationsAllowed} = options
  const body = (request: FastifyRequest) =>
    (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>
  const ids = (request: FastifyRequest) => {
    const params = request.params as any
    return {communityId: String(params?.communityId ?? ''), eventId: String(params?.eventId ?? '')}
  }
  const fail = (reply: FastifyReply, request: FastifyRequest, error: unknown, fallback: string) => {
    const code = (error as {code?: string})?.code
    const known = KNOWN.includes(code ?? '')
    if (!known) request.log.error({err: error}, fallback)
    return reply.code(statusForError((known ? code : 'SERVER_ERROR') as any))
      .send(failureEnvelope((known ? code : 'SERVER_ERROR') as any, known ? (error as Error).message : fallback, request.id))
  }
  const authed = (
    fallback: string,
    handler: (actorId: string, request: FastifyRequest) => Promise<unknown>,
    created = false, mutation = true,
  ) => async (request: FastifyRequest, reply: FastifyReply) => {
    if (mutation && !mutationsAllowed) {
      return reply.code(statusForError('CAPABILITY_DISABLED' as any))
        .send(failureEnvelope('CAPABILITY_DISABLED' as any, 'Mutations disabled', request.id))
    }
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.code(created ? 201 : 200).send(successEnvelope(await handler(auth.actorId, request), request.id))
    } catch (error) { return fail(reply, request, error, fallback) }
  }

  app.get('/v1/communities/:communityId/events/:eventId/questions', profileConfig, authed('Event questions failed', (actorId, request) => {
    const {communityId, eventId} = ids(request)
    return service.currentForm(actorId, communityId, eventId)
  }, false, false))
  app.post('/v1/communities/:communityId/events/:eventId/questions', writeConfig, authed('Event questions publish failed', (actorId, request) => {
    const {communityId, eventId} = ids(request)
    return service.publishForm(actorId, communityId, eventId, body(request))
  }, true))
  app.post('/v1/communities/:communityId/events/:eventId/questions/submissions', writeConfig, authed('Event answers failed', (actorId, request) => {
    const {communityId, eventId} = ids(request)
    return service.submit(actorId, communityId, eventId, body(request))
  }, true))
  app.get('/v1/communities/:communityId/events/:eventId/questions/host', profileConfig, authed('Event answers failed', (actorId, request) => {
    const {communityId, eventId} = ids(request)
    return service.hostView(actorId, communityId, eventId)
  }, false, false))
  app.get('/v1/communities/:communityId/events/:eventId/questions/export.csv', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {communityId, eventId} = ids(request)
      const csv = await service.exportCsv(auth.actorId, communityId, eventId)
      return reply.header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', 'attachment; filename="event-answers.csv"')
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff').send(csv)
    } catch (error) { return fail(reply, request, error, 'Event answers export failed') }
  })
}
