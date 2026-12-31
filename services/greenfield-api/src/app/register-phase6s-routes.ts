import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {RecoveryService} from '../accounts/recovery.js'
import {MailService} from '../mail/service.js'
import {AppearanceService} from '../domains/appearance/service.js'
import {LiveCommentPublisher} from '../domains/comments/live.js'
import {resolveActingActor} from '../domains/company-pages/service.js'
import {CommentService} from '../domains/comments/service.js'
import {MentionService} from '../domains/mentions/service.js'
import {QuoteService} from '../domains/quotes/service.js'
import {ReactionService} from '../domains/reactions/service.js'
import {SaveService} from '../domains/saves/service.js'
import {ReadingService, type HistorySection} from '../domains/reading/service.js'
import {ExtensionLifecycleService} from '../extensions/lifecycle-service.js'
import {FunctionJobService} from '../functions/job-service.js'
import {GreenfieldSessionService} from '../sessions/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {decodeCursor, parseLimit} from '../transport/pagination.js'

function sendError(reply: any, code: any, message: string, requestId: string) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId))
}

function mapDomainError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (
    code === 'VALIDATION_FAILED' ||
    code === 'NOT_FOUND' ||
    code === 'FORBIDDEN' ||
    code === 'CONFLICT' ||
    code === 'UNAUTHENTICATED' ||
    code === 'CAPABILITY_DISABLED'
  ) {
    return reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId, error.details ? {details: error.details} : undefined))
  }
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

export async function registerPhase6sRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  opts: {
    greenfieldSessions: GreenfieldSessionService
    mutationsAllowed: boolean
    writeConfig: Record<string, unknown>
    feedConfig: Record<string, unknown>
    profileConfig: Record<string, unknown>
    authWriteConfig: Record<string, unknown>
    /** Live comment fan-out over the messaging socket; absent means off. */
    liveComments?: LiveCommentPublisher
  },
): Promise<void> {
  const reactions = new ReactionService(db)
  const comments = new CommentService(db, config.publicApiUrl)
  const quotes = new QuoteService(db, config.publicApiUrl)
  const saves = new SaveService(db, config.publicApiUrl)
  const reading = new ReadingService(db, config.publicApiUrl)
  const mentions = new MentionService(db)
  const appearance = new AppearanceService(db)
  // GF-AUTH-FLOWS-01b (#193): the legacy /v1/accounts/recovery/request route is part of the
  // frozen contract baseline, so it is kept but delegates to the same mailed send path as
  // /v1/accounts/forgot-password. A RecoveryService without a mail queue minted tokens that
  // counted toward the 3/hour reset cap without ever sending a reset mail.
  const recovery = new RecoveryService(db, config, new MailService(db, config))
  const lifecycle = new ExtensionLifecycleService(db)
  const functionJobs = new FunctionJobService(db)
  const live = opts.liveComments ?? new LiveCommentPublisher(db, null, false)
  const now = () => new Date().toISOString()
  const fanOut = (request: any, task: () => Promise<unknown>) => {
    if (!live.active) return
    task().catch(error => request.log.warn({error: error?.message}, 'live comment publish failed'))
  }
  const commentEvent = (request: any, commentId: string, type: 'post.comment.updated' | 'post.comment.deleted' | 'post.comment.reactions') =>
    fanOut(request, async () => {
      const located = await comments.locate(commentId)
      if (located) await live.publish(located.postId, {type, postId: located.postId, commentId, at: now()}, located.authorActorId)
    })

  const requireGreenfieldAuth = async (request: any, reply: any) => {
    const header = request.headers.authorization
    const resolved = header?.startsWith('Bearer ')
      ? await opts.greenfieldSessions.resolveAccess(header.slice(7).trim())
      : null
    if (!resolved) {
      sendError(reply, 'UNAUTHENTICATED', 'Authentication required', request.id)
      return null
    }
    return resolved
  }

  // --- Reactions ---
  app.put('/v1/posts/:postId/reaction', opts.writeConfig, async (request, reply) => {
    if (!opts.mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const type = (request.body as {type?: string} | null)?.type ?? null
      const summary = await reactions.setReaction(auth.actorId, postId, type as any)
      fanOut(request, () => live.publish(postId, {type: 'post.engagement', postId, at: now()}))
      return reply.send(successEnvelope(summary, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Reaction failed')
    }
  })
  app.delete('/v1/posts/:postId/reaction', opts.writeConfig, async (request, reply) => {
    if (!opts.mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const summary = await reactions.setReaction(auth.actorId, postId, null)
      fanOut(request, () => live.publish(postId, {type: 'post.engagement', postId, at: now()}))
      return reply.send(successEnvelope(summary, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Reaction removal failed')
    }
  })
  app.get('/v1/posts/:postId/reactions', opts.feedConfig, async (request, reply) => {
    try {
      const {postId} = request.params as {postId: string}
      return reply.send(
        successEnvelope(await reactions.listReactions(request.auth?.actorId ?? null, postId), request.id),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Failed to load reactions')
    }
  })

  // --- Comments ---
  app.get('/v1/posts/:postId/comments', opts.feedConfig, async (request, reply) => {
    try {
      const {postId} = request.params as {postId: string}
      // Find 403: ?sort=recent|liked|oldest, validated in the service after
      // the read policy (anything else, 'relevant' included, is a 400).
      // Absent keeps the legacy order; thread replies stay chronological.
      const items = await comments.listComments(request.auth?.actorId ?? null, postId, ((request.query ?? {}) as Record<string, unknown>).sort)
      return reply.send(successEnvelope({items}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Failed to load comments')
    }
  })
  app.post('/v1/posts/:postId/comments', opts.writeConfig, async (request, reply) => {
    if (!opts.mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const text = String((request.body as any)?.text ?? '')
      const actingActorId = await resolveActingActor(db, auth.accountId, request.headers['x-acting-actor'], auth.actorId)
      const created = await comments.createComment(actingActorId, postId, text, {accountId: auth.accountId, raw: (request.body as any)?.media}, (request.body as any)?.quotedCommentId)
      await mentions.storeMentions(actingActorId, 'comment', created.comment_id, text)
      fanOut(request, () => live.publish(created.post_id, {type: 'post.comment.created', postId: created.post_id, commentId: created.comment_id, parentCommentId: null, at: now()}, actingActorId))
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Failed to create comment')
    }
  })
  app.get('/v1/comments/:commentId/replies', opts.feedConfig, async (request, reply) => {
    try {
      const {commentId} = request.params as {commentId: string}
      const items = await comments.listReplies(request.auth?.actorId ?? null, commentId)
      return reply.send(successEnvelope({items}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Failed to load replies')
    }
  })
  app.post('/v1/comments/:commentId/replies', opts.writeConfig, async (request, reply) => {
    if (!opts.mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {commentId} = request.params as {commentId: string}
      const text = String((request.body as any)?.text ?? '')
      const actingActorId = await resolveActingActor(db, auth.accountId, request.headers['x-acting-actor'], auth.actorId)
      const created = await comments.createReply(actingActorId, commentId, text, {accountId: auth.accountId, raw: (request.body as any)?.media})
      await mentions.storeMentions(actingActorId, 'comment', created.comment_id, text)
      fanOut(request, () => live.publish(created.post_id, {type: 'post.comment.created', postId: created.post_id, commentId: created.comment_id, parentCommentId: created.parent_comment_id ?? null, at: now()}, actingActorId))
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Failed to create reply')
    }
  })
  app.patch('/v1/comments/:commentId', opts.writeConfig, async (request, reply) => {
    if (!opts.mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {commentId} = request.params as {commentId: string}
      const body = request.body as {text?: string; expectedVersion?: number}
      const updated = await comments.updateComment(
        auth.actorId,
        commentId,
        String(body.text ?? ''),
        Number(body.expectedVersion),
      )
      commentEvent(request, commentId, 'post.comment.updated')
      return reply.send(successEnvelope(updated, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Failed to update comment')
    }
  })
  app.delete('/v1/comments/:commentId', opts.writeConfig, async (request, reply) => {
    if (!opts.mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {commentId} = request.params as {commentId: string}
      await comments.deleteComment(auth.actorId, commentId)
      commentEvent(request, commentId, 'post.comment.deleted')
      return reply.send(successEnvelope({deleted: true}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Failed to delete comment')
    }
  })
  app.put('/v1/comments/:commentId/poll/vote', opts.writeConfig, async (request, reply) => {
    if (!opts.mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {commentId} = request.params as {commentId: string}
      const raw = (request.body as {optionIndex?: unknown} | null)?.optionIndex
      const updated = await comments.votePoll(auth.actorId, commentId, raw === null || raw === undefined ? null : Number(raw))
      return reply.send(successEnvelope(updated, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Poll vote failed')
    }
  })
  for (const [method, pinned] of [['put', true], ['delete', false]] as const) {
    app[method]('/v1/comments/:commentId/pin', opts.writeConfig, async (request, reply) => {
      if (!opts.mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
      const auth = requireCapability(request, reply, 'post:engage')
      if (!auth) return
      try {
        const {commentId} = request.params as {commentId: string}
        return reply.send(successEnvelope(await comments.setPinned(auth.actorId, commentId, pinned), request.id))
      } catch (error) {
        return mapDomainError(reply, error, request.id, pinned ? 'Pin failed' : 'Unpin failed')
      }
    })
  }
  app.put('/v1/comments/:commentId/reaction', opts.writeConfig, async (request, reply) => {
    if (!opts.mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {commentId} = request.params as {commentId: string}
      const type = (request.body as {type?: string} | null)?.type ?? null
      await comments.setCommentReaction(auth.actorId, commentId, type as any)
      commentEvent(request, commentId, 'post.comment.reactions')
      return reply.send(successEnvelope({ok: true}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Comment reaction failed')
    }
  })
  app.delete('/v1/comments/:commentId/reaction', opts.writeConfig, async (request, reply) => {
    if (!opts.mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const {commentId} = request.params as {commentId: string}
      await comments.setCommentReaction(auth.actorId, commentId, null)
      commentEvent(request, commentId, 'post.comment.reactions')
      return reply.send(successEnvelope({ok: true}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Comment reaction removal failed')
    }
  })

  // --- Quote / save list (repost already exists) ---
  app.post('/v1/posts/:postId/quote', opts.writeConfig, async (request, reply) => {
    if (!opts.mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'post:create')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const commentary = String((request.body as any)?.commentary ?? '')
      const created = await quotes.createQuote(auth.actorId, postId, commentary)
      await mentions.storeMentions(auth.actorId, 'post', created.postId, commentary)
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Quote failed')
    }
  })
  // Find 210a: real Quotes list (read-only; detach needs schema, parked).
  // Authenticated only (social:read): a signed-out request is 401 before any
  // post lookup, so the list is never a public enumeration surface. For a
  // signed-in viewer the service 404s identically for a missing, private,
  // blocked or hidden original and skips every quoting post they cannot read.
  app.get('/v1/posts/:postId/quotes', {
    ...opts.feedConfig,
    schema: {querystring: {type: 'object', additionalProperties: false, properties: {
      limit: {type: 'integer', minimum: 1, maximum: 50}, cursor: {type: 'string', minLength: 1, maxLength: 512},
    }}},
  }, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      const query = (request.query ?? {}) as Record<string, unknown>
      const page = await quotes.listQuotes(auth.actorId, postId, parseLimit(query.limit), decodeCursor(query.cursor))
      return reply.send(successEnvelope(page, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Failed to load quotes')
    }
  })
  app.get('/v1/saves', {
    ...opts.feedConfig,
    schema: {querystring: {type: 'object', additionalProperties: false, properties: {
      limit: {type: 'integer', minimum: 1, maximum: 50}, cursor: {type: 'string', minLength: 1, maxLength: 512},
    }}},
  }, async (request, reply) => {
    const auth = requireCapability(request, reply, 'saved:manage')
    if (!auth) return
    try {
      const query = (request.query ?? {}) as Record<string, unknown>
      const page = await saves.listSaves(auth.actorId, parseLimit(query.limit), decodeCursor(query.cursor))
      return reply.send(successEnvelope(page, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Failed to load saves')
    }
  })

  // Find 425: link context for the reader -- links the server extracted
  // from the stored post text, plus the originating post re-authorised
  // for this viewer at request time. Authenticated only (social:read),
  // so it is never a public enumeration surface; a missing, private,
  // blocked, deleted or hidden post is one identical 404. Nothing is
  // fetched and no client-supplied URL is accepted.
  app.get('/v1/posts/:postId/link-context', {
    ...opts.feedConfig,
    schema: {querystring: {type: 'object', additionalProperties: false, properties: {}}},
  }, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {postId} = request.params as {postId: string}
      return reply.send(successEnvelope(await reading.linkContext(auth.actorId, postId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Failed to load link context')
    }
  })
  // Find 426: private History over the caller's own saves and likes.
  // saved:manage, the capability the saves list already requires, and
  // no parameter naming another identity. Watching and Reading answer
  // unavailable in the response: modula records no such progress and
  // this route starts recording none.
  app.get('/v1/me/history', {
    ...opts.feedConfig,
    schema: {querystring: {type: 'object', additionalProperties: false, properties: {
      section: {type: 'string', enum: ['saved', 'liked', 'watching', 'reading']},
      limit: {type: 'integer', minimum: 1, maximum: 50}, cursor: {type: 'string', minLength: 1, maxLength: 512},
    }}},
  }, async (request, reply) => {
    const auth = requireCapability(request, reply, 'saved:manage')
    if (!auth) return
    try {
      const query = (request.query ?? {}) as Record<string, unknown>
      const page = await reading.history(auth.actorId, (query.section as HistorySection | undefined) ?? 'saved', parseLimit(query.limit), decodeCursor(query.cursor))
      return reply.send(successEnvelope(page, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Failed to load history')
    }
  })

  // --- Appearance ---
  app.get('/v1/accounts/me/appearance', opts.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    return reply.send(successEnvelope(await appearance.get(auth.accountId), request.id))
  })
  app.patch('/v1/accounts/me/appearance', opts.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(
        successEnvelope(await appearance.patch(auth.accountId, (request.body as any) ?? {}), request.id),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Appearance update failed')
    }
  })

  // --- Recovery ---
  app.post('/v1/accounts/recovery/request', opts.authWriteConfig, async (request, reply) => {
    try {
      const email = String((request.body as any)?.email ?? '')
      return reply.send(successEnvelope(await recovery.requestRecovery(email, {correlationId: request.id}), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Recovery request failed')
    }
  })
  app.post('/v1/accounts/recovery/complete', opts.authWriteConfig, async (request, reply) => {
    try {
      const body = request.body as {token?: string; password?: string}
      await recovery.completeRecovery(String(body.token ?? ''), String(body.password ?? ''))
      return reply.send(successEnvelope({recovered: true}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Recovery failed')
    }
  })

  // --- Extension lifecycle ---
  app.post('/v1/extensions/:extensionId/enable', opts.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {extensionId} = request.params as {extensionId: string}
      return reply.send(successEnvelope(await lifecycle.enable(auth.accountId, extensionId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Enable failed')
    }
  })
  app.post('/v1/extensions/:extensionId/disable', opts.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {extensionId} = request.params as {extensionId: string}
      return reply.send(successEnvelope(await lifecycle.disable(auth.accountId, extensionId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Disable failed')
    }
  })
  app.patch('/v1/extensions/:extensionId/configuration', opts.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {extensionId} = request.params as {extensionId: string}
      return reply.send(
        successEnvelope(
          await lifecycle.configure(auth.accountId, extensionId, (request.body as any)?.configuration ?? {}),
          request.id,
        ),
      )
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Configuration failed')
    }
  })

  // --- Function jobs ---
  app.get('/v1/function-jobs/:jobId', opts.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {jobId} = request.params as {jobId: string}
      return reply.send(successEnvelope(await functionJobs.getJob(auth.accountId, jobId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Job lookup failed')
    }
  })
  app.post('/v1/function-jobs/:jobId/cancel', opts.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {jobId} = request.params as {jobId: string}
      return reply.send(successEnvelope(await functionJobs.cancel(auth.accountId, jobId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Cancel failed')
    }
  })

  // Enhance function invoke to support job queue without installation for first-party helpers.
  app.post('/v1/functions/:functionId/jobs', opts.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply)
    if (!auth) return
    try {
      const {functionId} = request.params as {functionId: string}
      const input = ((request.body as any)?.input ?? {}) as Record<string, unknown>
      return reply.code(202).send(successEnvelope(await functionJobs.invoke(auth.accountId, functionId, input), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Function job enqueue failed')
    }
  })
}
