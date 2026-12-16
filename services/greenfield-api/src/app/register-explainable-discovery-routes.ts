import type {FastifyInstance, FastifyReply} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {ExplainableDiscoveryService} from '../domains/discovery/explainable.js'
import {requireAuth} from '../security/auth-context.js'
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
  config: AppConfig,
  options: {feedConfig: RateConfig},
): Promise<void> {
  const discovery = new ExplainableDiscoveryService(db, config.publicApiUrl)

  // Find 415: related posts for after a thread ends. Signed-in only,
  // because the opt-in preference and the viewer's blocks, mutes and
  // muted topics are part of the answer.
  app.get('/v1/posts/:postId/related', options.feedConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const limit = boundedLimit((request.query as Record<string, unknown>)?.limit, 5, 10)
      const result = await discovery.relatedPosts(postId, auth.actorId, auth.accountId, limit)
      if (!result) return sendError(reply, 'NOT_FOUND', 'Post not found', request.id)
      return reply.header('Cache-Control', 'no-store').send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to load related posts')
    }
  })

  // Find 855, honest slice: frequent public hashtags with real counts.
  // Public like the identity shelf, with the viewer applied when known
  // so blocks and private identities answer the same 404 as unknown.
  app.get('/v1/profiles/:handle/topics', options.feedConfig, async (request, reply) => {
    try {
      const {handle} = request.params as {handle: string}
      const limit = boundedLimit((request.query as Record<string, unknown>)?.limit, 5, 10)
      const result = await discovery.identityTopics(handle, request.auth?.actorId ?? null, limit)
      if (!result) return sendError(reply, 'NOT_FOUND', 'Identity not found', request.id)
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to load identity topics')
    }
  })
}
