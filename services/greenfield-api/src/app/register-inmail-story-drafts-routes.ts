import type {CreateInMailDraftInput, CreateStoryDraftInput, UpdateInMailDraftInput, UpdateStoryDraftInput} from '@modula/api-contracts'
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {InMailDraftService} from '../domains/drafts/inmail-drafts.js'
import {StoryDraftService} from '../domains/drafts/story-drafts.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {decodeCursor, parseLimit, toCursorPage} from '../transport/pagination.js'

type RateConfig = Record<string, unknown>

const draftParams = {type: 'object', additionalProperties: false, required: ['draftId'],
  properties: {draftId: {type: 'string', format: 'uuid'}}}
const pageQuery = {type: 'object', additionalProperties: false, properties: {
  limit: {type: 'integer', minimum: 1, maximum: 50}, cursor: {type: 'string', minLength: 1, maxLength: 512},
}}
const expectedVersionQuery = {type: 'object', additionalProperties: false, required: ['expectedVersion'],
  properties: {expectedVersion: {type: 'integer', minimum: 1}}}
const expectedVersionBody = {type: 'object', additionalProperties: false, required: ['expectedVersion'],
  properties: {expectedVersion: {type: 'integer', minimum: 1}}}

const inMailAttachmentItems = {type: 'array', maxItems: 4, items: {
  type: 'object', additionalProperties: false, required: ['attachmentId'],
  properties: {attachmentId: {type: 'string', format: 'uuid'}},
}}
const inMailDraftProperties = {
  recipients: {type: 'array', maxItems: 10, items: {type: 'string', maxLength: 320}},
  subject: {type: ['string', 'null'], maxLength: 180},
  body: {type: 'string', maxLength: 20000},
  attachments: inMailAttachmentItems,
  threadId: {type: ['string', 'null'], maxLength: 200},
  replyToMessageId: {type: ['string', 'null'], maxLength: 200},
}
const storyDraftProperties = {
  media: {type: 'object', additionalProperties: false, required: ['attachmentId', 'mediaKind'], properties: {
    attachmentId: {type: 'string', format: 'uuid'}, mediaKind: {type: 'string', enum: ['image', 'video']},
  }},
  overlay: {type: 'object', additionalProperties: false, required: ['schemaVersion'], properties: {
    schemaVersion: {type: 'integer', minimum: 1}, document: {},
  }},
  visibility: {type: ['string', 'null'], enum: ['public', 'followers', 'close', null]},
}

function sendError(reply: FastifyReply, code: any, message: string, requestId: string, details?: Record<string, unknown>) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId, details ? {details} : undefined))
}

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = (error as {code?: string})?.code
  if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'UNAUTHENTICATED', 'CAPABILITY_DISABLED'].includes(code ?? '')) {
    const details = (error as {details?: Record<string, unknown>})?.details
    return sendError(reply, code, (error as Error).message || fallback, requestId, details)
  }
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

function rejectUnknownBody(allowed: readonly string[]) {
  const permitted = new Set(allowed)
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) return
    const unknown = Object.keys(request.body as Record<string, unknown>).filter(key => !permitted.has(key))
    if (unknown.length > 0) return sendError(reply, 'VALIDATION_FAILED', `Unknown request field: ${unknown[0]}`, request.id)
  }
}

/**
 * Drafts Sync routes (migration 173): In-Mail drafts gated by the same
 * capability the In-Mail send routes require (`post:engage`), Story
 * drafts by `post:create` (the story publish capability). Mirrors
 * register-collections-drafts-routes for post drafts.
 */
export async function registerInMailStoryDraftsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  const inMailDrafts = new InMailDraftService(db, config)
  const storyDrafts = new StoryDraftService(db, config)
  const {profileConfig, writeConfig, mutationsAllowed} = options
  const mutationGate = (reply: FastifyReply, requestId: string) => {
    if (mutationsAllowed) return true
    sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', requestId)
    return false
  }
  const contextFor = (request: FastifyRequest) => ({
    requestId: request.id, correlationId: request.id, accountId: request.auth?.accountId ?? null,
  })

  app.get('/v1/me/inmail/drafts', {...profileConfig, schema: {querystring: pageQuery}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const query = (request.query ?? {}) as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const items = await inMailDrafts.list(auth.actorId, limit, decodeCursor(query.cursor))
      return reply.send(successEnvelope(toCursorPage(items, limit, item => `${item.updatedAt}|${item.id}`), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to list In-Mail drafts') }
  })

  app.post('/v1/me/inmail/drafts', {
    ...writeConfig, preValidation: rejectUnknownBody(['idempotencyKey', ...Object.keys(inMailDraftProperties)]),
    schema: {body: {type: 'object', additionalProperties: false, properties: {
      idempotencyKey: {type: 'string', minLength: 1, maxLength: 200}, ...inMailDraftProperties,
    }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const outcome = await inMailDrafts.create(auth.actorId, request.body as CreateInMailDraftInput, contextFor(request))
      return reply.code(outcome.created ? 201 : 200).send(successEnvelope({draft: outcome.draft}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to create In-Mail draft') }
  })

  app.get('/v1/me/inmail/drafts/:draftId', {...profileConfig, schema: {params: draftParams}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {draftId} = request.params as {draftId: string}
      return reply.send(successEnvelope({draft: await inMailDrafts.get(auth.actorId, draftId)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load In-Mail draft') }
  })

  app.patch('/v1/me/inmail/drafts/:draftId', {
    ...writeConfig, preValidation: rejectUnknownBody(['expectedVersion', ...Object.keys(inMailDraftProperties)]),
    schema: {params: draftParams, body: {type: 'object', additionalProperties: false,
      required: ['expectedVersion'], minProperties: 2, properties: {
        expectedVersion: {type: 'integer', minimum: 1}, ...inMailDraftProperties,
      }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {draftId} = request.params as {draftId: string}
      const draft = await inMailDrafts.update(auth.actorId, draftId, request.body as UpdateInMailDraftInput, contextFor(request))
      return reply.send(successEnvelope({draft}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to update In-Mail draft') }
  })

  app.delete('/v1/me/inmail/drafts/:draftId', {
    ...writeConfig, schema: {params: draftParams, querystring: expectedVersionQuery},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {draftId} = request.params as {draftId: string}
      await inMailDrafts.remove(auth.actorId, draftId, Number((request.query as {expectedVersion: number}).expectedVersion), contextFor(request))
      return reply.send(successEnvelope({deleted: true}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to delete In-Mail draft') }
  })

  app.post('/v1/me/inmail/drafts/:draftId/send', {
    ...writeConfig, preValidation: rejectUnknownBody(['expectedVersion']),
    schema: {params: draftParams, body: expectedVersionBody},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {draftId} = request.params as {draftId: string}
      const outcome = await inMailDrafts.send(auth.actorId, draftId,
        (request.body as {expectedVersion: number}).expectedVersion, contextFor(request))
      return reply.code(outcome.created ? 201 : 200).send(successEnvelope(outcome, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to send In-Mail draft') }
  })

  app.get('/v1/me/story-drafts', {...profileConfig, schema: {querystring: pageQuery}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const query = (request.query ?? {}) as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const items = await storyDrafts.list(auth.actorId, limit, decodeCursor(query.cursor))
      return reply.send(successEnvelope(toCursorPage(items, limit, item => `${item.updatedAt}|${item.id}`), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to list story drafts') }
  })

  app.post('/v1/me/story-drafts', {
    ...writeConfig, preValidation: rejectUnknownBody(['idempotencyKey', ...Object.keys(storyDraftProperties)]),
    schema: {body: {type: 'object', additionalProperties: false, required: ['media'], properties: {
      idempotencyKey: {type: 'string', minLength: 1, maxLength: 200}, ...storyDraftProperties,
    }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const outcome = await storyDrafts.create(auth.actorId, request.body as CreateStoryDraftInput, contextFor(request))
      return reply.code(outcome.created ? 201 : 200).send(successEnvelope({draft: outcome.draft}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to create story draft') }
  })

  app.get('/v1/me/story-drafts/:draftId', {...profileConfig, schema: {params: draftParams}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const {draftId} = request.params as {draftId: string}
      return reply.send(successEnvelope({draft: await storyDrafts.get(auth.actorId, draftId)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load story draft') }
  })

  app.patch('/v1/me/story-drafts/:draftId', {
    ...writeConfig, preValidation: rejectUnknownBody(['expectedVersion', ...Object.keys(storyDraftProperties)]),
    schema: {params: draftParams, body: {type: 'object', additionalProperties: false,
      required: ['expectedVersion'], minProperties: 2, properties: {
        expectedVersion: {type: 'integer', minimum: 1}, ...storyDraftProperties,
      }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const {draftId} = request.params as {draftId: string}
      const draft = await storyDrafts.update(auth.actorId, draftId, request.body as UpdateStoryDraftInput, contextFor(request))
      return reply.send(successEnvelope({draft}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to update story draft') }
  })

  app.delete('/v1/me/story-drafts/:draftId', {
    ...writeConfig, schema: {params: draftParams, querystring: expectedVersionQuery},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const {draftId} = request.params as {draftId: string}
      await storyDrafts.remove(auth.actorId, draftId, Number((request.query as {expectedVersion: number}).expectedVersion), contextFor(request))
      return reply.send(successEnvelope({deleted: true}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to delete story draft') }
  })

  app.post('/v1/me/story-drafts/:draftId/publish', {
    ...writeConfig, preValidation: rejectUnknownBody(['expectedVersion']),
    schema: {params: draftParams, body: expectedVersionBody},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const {draftId} = request.params as {draftId: string}
      const outcome = await storyDrafts.publish(auth.actorId, draftId,
        (request.body as {expectedVersion: number}).expectedVersion, contextFor(request))
      return reply.code(outcome.created ? 201 : 200).send(successEnvelope(outcome, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to publish story draft') }
  })
}
