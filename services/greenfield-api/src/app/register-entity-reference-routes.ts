import type {FastifyInstance} from 'fastify'
import type {ModulaDb} from '../database/client.js'
import {DROP_CHECK_MAX_ITEMS, EntityReferenceService} from '../domains/entity-references/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

const kindSchema = {type: 'string', enum: ['post', 'community', 'communityEvent']}
const idSchema = {type: 'string', format: 'uuid'}

/**
 * Finds 680/681/696, server slice. Both handlers call requireCapability
 * inline so the Atlas records them as authenticated (the wrapper form
 * hides the auth call from the analyser — see saved-items routes).
 * Drop-check is a POST because it carries a bounded list, but it is
 * read-only: it performs no save and no collection write.
 */
export async function registerEntityReferenceRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  const references = new EntityReferenceService(db)

  app.get('/v1/entity-references/:kind/:id/preview', {
    ...options.feedConfig,
    schema: {params: {
      type: 'object', additionalProperties: false, required: ['kind', 'id'],
      properties: {kind: kindSchema, id: idSchema},
    }},
  }, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {kind, id} = request.params as {kind: any; id: string}
      return reply.send(successEnvelope({preview: await references.preview(auth.actorId, kind, id)}, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to preview entity')
    }
  })

  app.post('/v1/entity-references/drop-check', {
    ...options.writeConfig,
    schema: {body: {
      type: 'object', additionalProperties: false, required: ['items', 'target'],
      properties: {
        items: {
          type: 'array', minItems: 1, maxItems: DROP_CHECK_MAX_ITEMS,
          items: {
            type: 'object', additionalProperties: false, required: ['kind', 'id'],
            properties: {kind: kindSchema, id: idSchema},
          },
        },
        target: {
          type: 'object', additionalProperties: false, required: ['kind'],
          properties: {kind: {type: 'string', enum: ['collection', 'saved']}, id: idSchema},
        },
      },
    }},
  }, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const body = request.body as any
      if (body.target.kind === 'collection' && !body.target.id) {
        return reply.code(statusForError('VALIDATION_FAILED' as any))
          .send(failureEnvelope('VALIDATION_FAILED' as any, 'A collection target needs its id', request.id))
      }
      if (body.target.kind === 'saved' && body.target.id) {
        return reply.code(statusForError('VALIDATION_FAILED' as any))
          .send(failureEnvelope('VALIDATION_FAILED' as any, 'The saved target takes no id', request.id))
      }
      return reply.send(successEnvelope(
        await references.dropCheck(auth.actorId, body.items, body.target), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to check drop target')
    }
  })
}
