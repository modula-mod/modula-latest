import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {DailyDigestService} from '../domains/daily-digest/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

/**
 * DAILY-DIGEST-01. One read-only endpoint: the requesting account's day so
 * far — mentions and replies to the account, new releases for its installed
 * modules, and its own Moliboo's Genesis/certificate activity. Data only:
 * nothing is sent, pushed or emailed, and nothing is written. Everything
 * is scoped to the requesting account; another account's activity is
 * never visible here.
 *
 * GET /v1/me/digest/daily[?date=YYYY-MM-DD]
 */
export async function registerDailyDigestRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>},
): Promise<void> {
  const digest = new DailyDigestService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})

  app.get('/v1/me/digest/daily', read({
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {date: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$'}},
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const query = (request.query ?? {}) as {date?: string}
      return reply.send(successEnvelope(await digest.getDailyDigest(auth.accountId, query.date), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load your daily digest')
    }
  })
}
