import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {MorningHighlightsService} from '../domains/morning-highlights/service.js'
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
 * Find 884 — Morning Highlights. One read-only, caller-initiated endpoint:
 * the requesting actor's own saved posts in a deterministic disjoint daily
 * rotation, only while the `highlights.morning` app preference is on.
 * Nothing is written, sent, pushed or scheduled, nothing is recommended
 * or sponsored, and every post is re-authorised for the caller at read
 * time. Vault Notes and reading highlights, review history, keep/discard,
 * per-collection frequency, notifications and offline state have no
 * tables and are reported unavailable, never faked.
 *
 * GET /v1/me/morning-highlights[?date=YYYY-MM-DD&limit=1..10]
 *
 * The handler calls requireCapability inline so the Atlas static analysis
 * records the route as authenticated with capability social:read.
 */
export async function registerMorningHighlightsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>},
): Promise<void> {
  const highlights = new MorningHighlightsService(db, config.publicApiUrl)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})

  app.get('/v1/me/morning-highlights', read({
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          date: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$'},
          limit: {type: 'string', pattern: '^([1-9]|10)$'},
        },
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const query = (request.query ?? {}) as {date?: string; limit?: string}
      return reply.send(successEnvelope(await highlights.get(auth.actorId, auth.accountId, {
        date: query.date,
        limit: query.limit === undefined ? undefined : Number(query.limit),
      }), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load your morning highlights')
    }
  })
}
