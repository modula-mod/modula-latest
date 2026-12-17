import type {FastifyInstance, FastifyReply} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {EventScheduleService, parseWindow, scheduleToIcs} from '../domains/communities/event-schedule.js'
import {requireAuth} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

/**
 * Finds 988 + 973, read-only, no migration (see
 * domains/communities/event-schedule.ts for the honest scope).
 *
 *   GET /v1/communities/:communityId/event-conflicts  organiser-only
 *   GET /v1/me/event-schedule                          the caller's own
 *   GET /v1/me/event-schedule/ics                      same rows, iCal
 *
 * All three need a session; the calendar file is never behind a
 * guessable or token-in-URL link, because it carries member-only
 * location names and meeting links.
 */

type RateConfig = Record<string, unknown>

const communityParams = {
  type: 'object', additionalProperties: false, required: ['communityId'],
  properties: {communityId: {type: 'string', format: 'uuid'}},
}
const windowQuery = {
  type: 'object', additionalProperties: false,
  properties: {
    from: {type: 'string', format: 'date-time'},
    to: {type: 'string', format: 'date-time'},
  },
}
const scheduleQuery = {
  type: 'object', additionalProperties: false,
  properties: {
    ...windowQuery.properties,
    response: {type: 'string', enum: ['going', 'interested']},
    includeCancelled: {type: 'string', enum: ['true', 'false']},
  },
}

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = (error as {code?: string})?.code
  if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'UNAUTHENTICATED'].includes(code ?? '')) {
    return reply.code(statusForError(code as any)).send(failureEnvelope(code as any, (error as Error).message || fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

type ScheduleQuery = {from?: string; to?: string; response?: 'going' | 'interested'; includeCancelled?: string}

export async function registerEventScheduleRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {profileConfig: RateConfig},
): Promise<void> {
  const schedule = new EventScheduleService(db)
  const {profileConfig} = options

  app.get('/v1/communities/:communityId/event-conflicts', {
    ...profileConfig, schema: {params: communityParams, querystring: windowQuery},
  }, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      const {communityId} = request.params as {communityId: string}
      const query = (request.query ?? {}) as ScheduleQuery
      const result = await schedule.communityConflicts(auth.actorId, communityId, parseWindow(query.from, query.to))
      return reply.header('Cache-Control', 'no-store').send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load event conflicts')
    }
  })

  app.get('/v1/me/event-schedule', {
    ...profileConfig, schema: {querystring: scheduleQuery},
  }, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      const query = (request.query ?? {}) as ScheduleQuery
      const result = await schedule.personalSchedule(auth.actorId, parseWindow(query.from, query.to), {
        response: query.response,
        includeCancelled: query.includeCancelled === 'true',
      })
      return reply.header('Cache-Control', 'no-store').send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load your event schedule')
    }
  })

  app.get('/v1/me/event-schedule/ics', {
    ...profileConfig, schema: {querystring: scheduleQuery},
  }, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      const query = (request.query ?? {}) as ScheduleQuery
      const result = await schedule.personalSchedule(auth.actorId, parseWindow(query.from, query.to), {
        response: query.response,
        includeCancelled: query.includeCancelled === 'true',
      })
      return reply
        .header('Cache-Control', 'no-store')
        .header('Content-Type', 'text/calendar; charset=utf-8')
        .header('Content-Disposition', 'attachment; filename="modula-event-schedule.ics"')
        .send(scheduleToIcs(result.items))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to export your event schedule')
    }
  })
}
