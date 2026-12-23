import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {ConversationMuteService} from '../domains/notifications/conversation-mute.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CAPABILITY_DISABLED'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

const postIdParams = {
  type: 'object', additionalProperties: false, required: ['postId'],
  properties: {postId: {type: 'string', minLength: 1, maxLength: 128}},
}

/**
 * Find 416 — mute this conversation, not the person.
 *
 * GET    /v1/me/muted-conversations              the reviewable Quiet list
 *                                                (ids and times only), with
 *                                                the honest enforcement map
 * POST   /v1/posts/:postId/mute-conversation     mute (idempotent)
 * DELETE /v1/posts/:postId/mute-conversation     undo, even if the post is
 *                                                gone or no longer visible
 *
 * There is no identity or account parameter anywhere: the mutes are the
 * caller's own identity's by construction. Each handler calls
 * requireCapability inline so the Atlas static analysis records these
 * routes as AUTHENTICATED with capability social:mute.
 */
export async function registerConversationMuteRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>; mutationsAllowed: boolean},
): Promise<void> {
  void config
  const mutes = new ConversationMuteService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})
  const mutationsDisabled = () => Object.assign(new Error('Mutations disabled'), {code: 'CAPABILITY_DISABLED'})

  app.get('/v1/me/muted-conversations', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      return reply.header('Cache-Control', 'no-store')
        .send(successEnvelope(await mutes.list(auth.accountId, auth.actorId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load muted conversations')
    }
  })

  app.post('/v1/posts/:postId/mute-conversation', write({
    schema: {params: postIdParams},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      if (!options.mutationsAllowed) throw mutationsDisabled()
      const muted = await mutes.mute(auth.accountId, auth.actorId, request.params.postId)
      return reply.header('Cache-Control', 'no-store').send(successEnvelope(muted, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to mute that conversation')
    }
  })

  app.delete('/v1/posts/:postId/mute-conversation', write({
    schema: {params: postIdParams},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      if (!options.mutationsAllowed) throw mutationsDisabled()
      const removed = await mutes.unmute(auth.accountId, auth.actorId, request.params.postId)
      return reply.header('Cache-Control', 'no-store').send(successEnvelope(removed, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to unmute that conversation')
    }
  })
}
