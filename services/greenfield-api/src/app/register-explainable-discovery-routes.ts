import type {FastifyInstance, FastifyReply} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {ExplainableDiscoveryService} from '../domains/discovery/explainable.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

type RateConfig = Record<string, unknown>

function sendError(reply: FastifyReply, code: any, message: string, requestId: string) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId))
}

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = (error as {code?: string})?.code
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND') {
    return sendError(reply, code, (error as Error).message || fallback, requestId)
  }
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

/** A rail, not a feed: small by contract, and a bad limit is named, never guessed. */
function boundedLimit(value: unknown, fallback: number, maximum: number): number {
  if (value === undefined) return fallback
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw Object.assign(new Error(`limit must be an integer from 1 to ${maximum}`), {code: 'VALIDATION_FAILED'})
  }
  return parsed
}

export async function registerExplainableDiscoveryRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {feedConfig: RateConfig},
): Promise<void> {
  const discovery = new ExplainableDiscoveryService(db)

  // Find 855, honest slice: frequent public hashtags with real counts.
  // Public like the identity shelf, with the viewer applied when known
  // so blocks and private identities answer the same 404 as unknown.
  // Viewer-dependent, so no-store.
  app.get('/v1/profiles/:handle/topics', options.feedConfig, async (request, reply) => {
    try {
      const {handle} = request.params as {handle: string}
      const limit = boundedLimit((request.query as Record<string, unknown>)?.limit, 5, 10)
      const result = await discovery.identityTopics(handle, request.auth?.actorId ?? null, limit)
      if (!result) return sendError(reply, 'NOT_FOUND', 'Identity not found', request.id)
      return reply.header('Cache-Control', 'no-store').send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to load identity topics')
    }
  })
}
