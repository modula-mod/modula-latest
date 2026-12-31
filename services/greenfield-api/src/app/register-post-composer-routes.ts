import type {ComposerCapabilitiesDto, CreateScheduledPostInput, RetryScheduledPostInput, UpdateScheduledPostInput} from '@modula/api-contracts'
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {
  SCHEDULED_POST_MAX_LEAD_MS,
  SCHEDULED_POST_MIN_LEAD_MS,
  SCHEDULED_POST_PENDING_MAX,
  ScheduledPostService,
} from '../domains/posts/scheduling.js'
import {POST_EDIT_MAX_COUNT, POST_EDIT_WINDOW_MS, PostWriteService} from '../domains/posts/writes.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {decodeCursor, parseLimit, toCursorPage} from '../transport/pagination.js'

type RateConfig = Record<string, unknown>

const scheduledParams = {type: 'object', additionalProperties: false, required: ['scheduledPostId'],
  properties: {scheduledPostId: {type: 'string', format: 'uuid'}}}
const postParams = {type: 'object', additionalProperties: false, required: ['postId'],
  properties: {postId: {type: 'string', minLength: 1, maxLength: 64}}}
const pageQuery = {type: 'object', additionalProperties: false, properties: {
  limit: {type: 'integer', minimum: 1, maximum: 50}, cursor: {type: 'string', minLength: 1, maxLength: 512},
  state: {type: 'string', enum: ['pending', 'publishing', 'sent', 'failed', 'cancelled']},
}}
const expectedVersionQuery = {type: 'object', additionalProperties: false, required: ['expectedVersion'],
  properties: {expectedVersion: {type: 'integer', minimum: 1}}}
const contentItems = {type: 'array', maxItems: 10, uniqueItems: false, items: {
  type: 'object', additionalProperties: false, required: ['type', 'attachmentId'],
  properties: {
    type: {type: 'string', enum: ['image', 'video', 'audio', 'pdf', 'document']},
    attachmentId: {type: 'string', format: 'uuid'}, caption: {type: 'string', maxLength: 1000},
  },
}}
// A-S1: the article payload gate. Coarse on purpose — the deep block
// validation lives in the service (normalizeArticleInput), the same
// split POST /v1/posts uses (no route schema there at all).
const articlePayload = {type: 'object', additionalProperties: false, required: ['title', 'body'], properties: {
  title: {type: 'string', minLength: 1, maxLength: 200},
  subtitle: {type: ['string', 'null'], maxLength: 280},
  headerImageAttachmentId: {type: ['string', 'null'], format: 'uuid'},
  body: {type: 'array', minItems: 1, maxItems: 500, items: {type: 'object'}},
}}
const scheduledProperties = {
  // 10,000 is the long-post cap; the service enforces the per-kind cap
  // (5,000 text / 10,000 long / article body rules) exactly.
  text: {type: 'string', maxLength: 10000}, feed: {type: 'string', enum: ['following', 'forYou', 'modules']},
  audience: {type: 'string', enum: ['public', 'followers', 'private']},
  replyPermission: {type: 'string', enum: ['everyone', 'followers', 'mentioned', 'none']},
  content: contentItems, publishToAtproto: {type: 'boolean'},
  kind: {type: 'string', enum: ['long']},
  article: articlePayload,
  publishAt: {type: 'string', format: 'date-time'},
  idempotencyKey: {type: 'string', maxLength: 200},
  disclosures: {type: 'object', additionalProperties: false, required: ['aiMade', 'paidPartnership'],
    properties: {aiMade: {type: 'boolean'}, paidPartnership: {type: 'boolean'}}},
}

function sendError(reply: FastifyReply, code: any, message: string, requestId: string) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId))
}

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = (error as {code?: string})?.code
  if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'REVISION_CONFLICT', 'UNAUTHENTICATED', 'CAPABILITY_DISABLED'].includes(code ?? '')) {
    return sendError(reply, code, (error as Error).message || fallback, requestId)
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
 * Post scheduling + edit history (P13, migration 149).
 *
 *   GET    /v1/composer/capabilities            limits for the native composer
 *   POST   /v1/me/scheduled-posts              schedule a post (worker publishes it)
 *   GET    /v1/me/scheduled-posts              list mine (?state=pending…)
 *   GET    /v1/me/scheduled-posts/:id          one scheduled post
 *   PATCH  /v1/me/scheduled-posts/:id          edit / reschedule while pending
 *   DELETE /v1/me/scheduled-posts/:id          cancel (?expectedVersion=N)
 *   POST   /v1/me/scheduled-posts/:id/send-now publish at once
 *   POST   /v1/me/scheduled-posts/:id/retry    queue a failed post again (find 179)
 *   GET    /v1/posts/:postId/edits             edit history (post readers)
 *
 * Drafts live under /v1/me/drafts (migration 087) and are untouched here.
 * Editing a published post is PATCH /v1/posts/:postId (register-routes.ts);
 * the 1-hour window, 5-edit cap and history live in PostWriteService.update.
 */
export async function registerPostComposerRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  const scheduled = new ScheduledPostService(db, config)
  const postWrites = new PostWriteService(db, config)
  const {profileConfig, writeConfig, mutationsAllowed} = options
  const mutationGate = (reply: FastifyReply, requestId: string) => {
    if (mutationsAllowed) return true
    sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', requestId)
    return false
  }
  const contextFor = (request: FastifyRequest) => ({
    requestId: request.id, correlationId: request.id, accountId: request.auth?.accountId ?? null,
  })

  app.get('/v1/composer/capabilities', {...profileConfig}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const capabilities: ComposerCapabilitiesDto = {
      scheduledPosts: {
        enabled: true,
        minLeadSeconds: SCHEDULED_POST_MIN_LEAD_MS / 1000,
        maxLeadDays: Math.round(SCHEDULED_POST_MAX_LEAD_MS / 86_400_000),
        maxPending: SCHEDULED_POST_PENDING_MAX,
      },
      drafts: {enabled: true},
      postEdits: {enabled: true, windowSeconds: POST_EDIT_WINDOW_MS / 1000, maxEdits: POST_EDIT_MAX_COUNT},
    }
    return reply.send(successEnvelope(capabilities, request.id))
  })

  app.post('/v1/me/scheduled-posts', {
    ...writeConfig, preValidation: rejectUnknownBody(['idempotencyKey', 'text', 'feed', 'audience', 'replyPermission', 'disclosures', 'content', 'publishToAtproto', 'kind', 'article', 'publishAt']),
    schema: {body: {type: 'object', additionalProperties: false, required: ['text', 'publishAt'], properties: scheduledProperties}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const {scheduled: created, created: isNew} = await scheduled.create(auth.actorId, request.body as CreateScheduledPostInput, contextFor(request))
      return reply.code(isNew ? 201 : 200).send(successEnvelope({scheduledPost: created}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to schedule post') }
  })

  app.get('/v1/me/scheduled-posts', {...profileConfig, schema: {querystring: pageQuery}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const query = (request.query ?? {}) as Record<string, unknown>
      const limit = parseLimit(query.limit)
      const items = await scheduled.list(auth.actorId, limit, decodeCursor(query.cursor), typeof query.state === 'string' ? query.state : null)
      return reply.send(successEnvelope(toCursorPage(items, limit, item => `${item.updatedAt}|${item.id}`), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to list scheduled posts') }
  })

  app.get('/v1/me/scheduled-posts/:scheduledPostId', {...profileConfig, schema: {params: scheduledParams}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {scheduledPostId} = request.params as {scheduledPostId: string}
      return reply.send(successEnvelope({scheduledPost: await scheduled.get(auth.actorId, scheduledPostId)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load scheduled post') }
  })

  app.patch('/v1/me/scheduled-posts/:scheduledPostId', {
    ...writeConfig, preValidation: rejectUnknownBody(['text', 'feed', 'audience', 'replyPermission', 'disclosures', 'content', 'publishToAtproto', 'kind', 'article', 'publishAt', 'expectedVersion']),
    schema: {params: scheduledParams, body: {type: 'object', additionalProperties: false,
      required: ['expectedVersion'], properties: {...scheduledProperties,
        // A-S1: article: null clears the article payload (turning a
        // scheduled article back into a text/long scheduled post); the
        // create schema only accepts a real payload.
        article: {...articlePayload, type: ['object', 'null']},
        expectedVersion: {type: 'integer', minimum: 1}}}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const {scheduledPostId} = request.params as {scheduledPostId: string}
      const updated = await scheduled.update(auth.actorId, scheduledPostId, request.body as UpdateScheduledPostInput, contextFor(request))
      return reply.send(successEnvelope({scheduledPost: updated}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to update scheduled post') }
  })

  app.delete('/v1/me/scheduled-posts/:scheduledPostId', {
    ...writeConfig, schema: {params: scheduledParams, querystring: expectedVersionQuery},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const {scheduledPostId} = request.params as {scheduledPostId: string}
      const query = (request.query ?? {}) as {expectedVersion?: number}
      const cancelled = await scheduled.cancel(auth.actorId, scheduledPostId, Number(query.expectedVersion), contextFor(request))
      return reply.send(successEnvelope({scheduledPost: cancelled}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to cancel scheduled post') }
  })

  app.post('/v1/me/scheduled-posts/:scheduledPostId/send-now', {
    ...writeConfig, schema: {params: scheduledParams, body: {type: 'object', additionalProperties: false}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const {scheduledPostId} = request.params as {scheduledPostId: string}
      const sent = await scheduled.sendNow(auth.actorId, scheduledPostId, contextFor(request))
      return reply.send(successEnvelope({scheduledPost: sent}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to send scheduled post now') }
  })

  app.post('/v1/me/scheduled-posts/:scheduledPostId/retry', {
    ...writeConfig, preValidation: rejectUnknownBody(['expectedVersion', 'publishAt']),
    schema: {params: scheduledParams, body: {type: 'object', additionalProperties: false,
      required: ['expectedVersion'], properties: {
        expectedVersion: {type: 'integer', minimum: 1},
        publishAt: {type: 'string', format: 'date-time'},
      }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const {scheduledPostId} = request.params as {scheduledPostId: string}
      const retried = await scheduled.retry(auth.actorId, scheduledPostId, request.body as RetryScheduledPostInput, contextFor(request))
      return reply.send(successEnvelope({scheduledPost: retried}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to retry scheduled post') }
  })

  app.get('/v1/posts/:postId/edits', {...profileConfig, schema: {params: postParams}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      return reply.send(successEnvelope(await postWrites.editHistory(auth.actorId, postId), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load post edit history') }
  })
}
