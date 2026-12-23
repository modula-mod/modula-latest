import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {QuietWordsService} from '../domains/feeds/quiet-words.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN', 'CAPABILITY_DISABLED'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  const details =
    error && typeof error === 'object' && 'details' in error && (error as any).details
    && typeof (error as any).details === 'object'
      ? (error as any).details as Record<string, unknown>
      : undefined
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId,
    details ? {details} : undefined))
}

const ruleIdParams = {
  type: 'object', additionalProperties: false, required: ['ruleId'],
  properties: {ruleId: {type: 'string', minLength: 1, maxLength: 128}},
}

/**
 * Find 149 — private Quiet words for the signed-in identity.
 *
 * GET    /v1/me/quiet-words                 active + finished, with the
 *                                            honest enforcement map
 * POST   /v1/me/quiet-words                 create (term, scope,
 *                                            duration, excludeFollowed)
 * POST   /v1/me/quiet-words/:ruleId/renew   renew or retime one rule
 * DELETE /v1/me/quiet-words/:ruleId         remove one rule
 *
 * There is no identity or account parameter anywhere: the rules are the
 * caller's own identity's by construction. Each handler calls
 * requireCapability inline so the Atlas static analysis records these
 * routes as AUTHENTICATED with capability social:mute.
 */
export async function registerQuietWordsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>; mutationsAllowed: boolean},
): Promise<void> {
  void config
  const quietWords = new QuietWordsService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})
  const mutationsDisabled = () => Object.assign(new Error('Mutations disabled'), {code: 'CAPABILITY_DISABLED'})

  app.get('/v1/me/quiet-words', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      return reply.header('Cache-Control', 'no-store')
        .send(successEnvelope(await quietWords.list(auth.accountId, auth.actorId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load quiet words')
    }
  })

  app.post('/v1/me/quiet-words', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['term'],
        properties: {
          term: {type: 'string', minLength: 1, maxLength: 200},
          scope: {type: 'string', enum: ['text-and-tags', 'tags-only']},
          duration: {type: 'string', enum: ['forever', '24h', '7d', '30d']},
          excludeFollowed: {type: 'boolean'},
        },
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      if (!options.mutationsAllowed) throw mutationsDisabled()
      const created = await quietWords.create(auth.accountId, auth.actorId, request.body)
      return reply.code(201).header('Cache-Control', 'no-store').send(successEnvelope(created, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to add that quiet word')
    }
  })

  app.post('/v1/me/quiet-words/:ruleId/renew', write({
    schema: {
      params: ruleIdParams,
      body: {
        type: 'object', additionalProperties: false, required: ['duration'],
        properties: {duration: {type: 'string', enum: ['forever', '24h', '7d', '30d']}},
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      if (!options.mutationsAllowed) throw mutationsDisabled()
      const renewed = await quietWords.renew(auth.accountId, auth.actorId, request.params.ruleId, request.body)
      return reply.header('Cache-Control', 'no-store').send(successEnvelope(renewed, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to renew that quiet word')
    }
  })

  app.delete('/v1/me/quiet-words/:ruleId', write({
    schema: {params: ruleIdParams},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:mute')
    if (!auth) return
    try {
      if (!options.mutationsAllowed) throw mutationsDisabled()
      const removed = await quietWords.remove(auth.accountId, auth.actorId, request.params.ruleId)
      return reply.header('Cache-Control', 'no-store').send(successEnvelope(removed, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to remove that quiet word')
    }
  })
}
