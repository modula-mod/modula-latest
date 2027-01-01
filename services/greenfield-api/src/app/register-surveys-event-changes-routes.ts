import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {CommunityEventChangesService} from '../domains/communities/event-changes.js'
import {CreatorSurveyService} from '../domains/monetisation/surveys.js'
import {requireCapability, type AuthContext} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

type RateConfig = Record<string, unknown>
const KNOWN = ['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT']

/** Finds 602/603 routes: voluntary creator surveys, free event changes. */
export async function registerSurveysEventChangesRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  const surveys = new CreatorSurveyService(db)
  const changes = new CommunityEventChangesService(db)
  const {profileConfig, writeConfig, mutationsAllowed} = options
  const body = (request: FastifyRequest) =>
    (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>
  const fail = (reply: FastifyReply, request: FastifyRequest, error: unknown, fallback: string) => {
    const code = (error as {code?: string})?.code
    const known = KNOWN.includes(code ?? '')
    if (!known) request.log.error({err: error}, fallback)
    return reply.code(statusForError((known ? code : 'SERVER_ERROR') as any))
      .send(failureEnvelope((known ? code : 'SERVER_ERROR') as any, known ? (error as Error).message : fallback, request.id))
  }
  const authed = (
    fallback: string,
    handler: (auth: AuthContext, request: FastifyRequest) => Promise<unknown>,
    created = false, mutation = true,
  ) => async (request: FastifyRequest, reply: FastifyReply) => {
    if (mutation && !mutationsAllowed) {
      return reply.code(statusForError('CAPABILITY_DISABLED' as any))
        .send(failureEnvelope('CAPABILITY_DISABLED' as any, 'Mutations disabled', request.id))
    }
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.code(created ? 201 : 200).header('Cache-Control', 'no-store')
        .send(successEnvelope(await handler(auth, request), request.id))
    } catch (error) { return fail(reply, request, error, fallback) }
  }
  const ids = (request: FastifyRequest) => {
    const params = request.params as any
    return {communityId: String(params?.communityId ?? ''), eventId: String(params?.eventId ?? '')}
  }

  app.post('/v1/creator/subscriptions/:subscriptionId/survey', writeConfig,
    authed('Survey failed', (auth, request) =>
      surveys.submit(auth.accountId, String((request.params as any)?.subscriptionId ?? ''), body(request)), true))
  app.get('/v1/creator/surveys/summary', profileConfig,
    authed('Survey summary failed', auth => surveys.creatorSummary(auth.accountId), false, false))

  app.get('/v1/communities/:communityId/events/:eventId/changes', profileConfig, authed('Event change policy failed', (auth, request) => {
    const {communityId, eventId} = ids(request)
    return changes.getPolicy(auth.actorId, communityId, eventId)
  }, false, false))
  app.put('/v1/communities/:communityId/events/:eventId/changes', writeConfig, authed('Event change policy failed', (auth, request) => {
    const {communityId, eventId} = ids(request)
    return changes.setPolicy(auth.actorId, communityId, eventId, body(request))
  }))
  app.get('/v1/communities/:communityId/events/:eventId/changes/options', profileConfig, authed('Event change options failed', (auth, request) => {
    const {communityId, eventId} = ids(request)
    return changes.options(auth.actorId, communityId, eventId)
  }, false, false))
  app.post('/v1/communities/:communityId/events/:eventId/changes/transfer', writeConfig, authed('Event transfer failed', (auth, request) => {
    const {communityId, eventId} = ids(request)
    return changes.transfer(auth.actorId, communityId, eventId, body(request))
  }, true))
}
