import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {ReelCompletionService} from '../domains/reels/service.js'
import {requireAuth} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

/**
 * P7 Reels completion (migration 145) routes.
 *
 * Remixes (Duet / Stitch / Remix), Series, templates, Trial Reels and
 * retention metrics on top of the existing reels-as-public-video-posts
 * model. GET /v1/reels/:id itself lives in
 * register-native-endpoint-routes.ts and is ungated in this change; the
 * routes here are the new completion surface.
 *
 * Reads that shape a public page take optional auth (request.auth);
 * writes and owner-only reads require a session (requireAuth).
 * Validation lives in ReelCompletionService; these handlers only map
 * domain errors to the envelope.
 */
const REEL_ID = /^[A-Za-z0-9._:-]{1,160}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
    return sendError(reply, code, error.message ?? fallback, requestId)
  }
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

function validReelId(request: any, reply: any, field = 'id'): string | null {
  const value = (request.params ?? {})[field]
  if (typeof value !== 'string' || !REEL_ID.test(value) || value === '.' || value === '..') {
    sendError(reply, 'VALIDATION_FAILED', 'Invalid reel id', request.id)
    return null
  }
  return value
}

function validUuid(request: any, reply: any, field: string): string | null {
  const value = (request.params ?? {})[field]
  if (typeof value !== 'string' || !UUID.test(value)) {
    sendError(reply, 'VALIDATION_FAILED', `Invalid ${field}`, request.id)
    return null
  }
  return value
}

export async function registerReelsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  opts: {feedConfig: Record<string, unknown>, writeConfig: Record<string, unknown>},
): Promise<void> {
  const reels = new ReelCompletionService(db, config)
  const {feedConfig, writeConfig} = opts

  // -- Remixes ---------------------------------------------------------------

  app.get('/v1/reels/:id/remixes', feedConfig, async (request, reply) => {
    const id = validReelId(request, reply)
    if (!id) return
    try {
      const data = await reels.listRemixes(id, request.auth?.actorId ?? null)
      return reply.send(successEnvelope({items: data}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not list remixes')
    }
  })

  app.post('/v1/reels/:id/remixes', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const id = validReelId(request, reply)
    if (!id) return
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const data = await reels.createRemix(auth.actorId, id, {
        reelId: body.reelId as string,
        kind: body.kind as string,
        layout: (body.layout as string | null) ?? null,
        clipStartMs: (body.clipStartMs as number | null) ?? null,
        clipEndMs: (body.clipEndMs as number | null) ?? null,
      }, {requestId: request.id})
      return reply.code(201).send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not create remix')
    }
  })

  // Native client contract (modula-native PR 438): the client links a remix
  // at the singular path with `postId` instead of `reelId`. Same behaviour
  // as the plural route above; a stitch still needs its clip window.
  app.post('/v1/reels/:id/remix', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const id = validReelId(request, reply)
    if (!id) return
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const data = await reels.createRemix(auth.actorId, id, {
        reelId: (body.postId as string | undefined) ?? (body.reelId as string),
        kind: body.kind as string,
        layout: (body.layout as string | null) ?? null,
        clipStartMs: (body.clipStartMs as number | null) ?? null,
        clipEndMs: (body.clipEndMs as number | null) ?? null,
      }, {requestId: request.id})
      return reply.code(201).send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not create remix')
    }
  })

  app.delete('/v1/reels/:id/remixes/:remixId', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const id = validReelId(request, reply)
    if (!id) return
    const remixId = validUuid(request, reply, 'remixId')
    if (!remixId) return
    try {
      await reels.deleteRemix(auth.actorId, id, remixId)
      return reply.send(successEnvelope({deleted: true}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not delete remix')
    }
  })

  // -- Remix settings --------------------------------------------------------

  app.get('/v1/reels/:id/remix-settings', feedConfig, async (request, reply) => {
    const id = validReelId(request, reply)
    if (!id) return
    try {
      const data = await reels.getRemixSettings(id, request.auth?.actorId ?? null)
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not read remix settings')
    }
  })

  app.patch('/v1/reels/:id/remix-settings', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const id = validReelId(request, reply)
    if (!id) return
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const data = await reels.updateRemixSettings(auth.actorId, id, {
        allowDuet: body.allowDuet as boolean | undefined,
        allowStitch: body.allowStitch as boolean | undefined,
        allowRemix: body.allowRemix as boolean | undefined,
      })
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not update remix settings')
    }
  })

  // -- Series ----------------------------------------------------------------

  app.post('/v1/reels/series', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const data = await reels.createSeries(auth.actorId, {
        title: body.title as string,
        description: (body.description as string | null) ?? null,
      }, {requestId: request.id})
      return reply.code(201).send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not create series')
    }
  })

  app.get('/v1/reels/series', feedConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      const data = await reels.listMySeries(auth.actorId)
      return reply.send(successEnvelope({items: data}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not list series')
    }
  })

  app.get('/v1/reels/series/:seriesId', feedConfig, async (request, reply) => {
    const seriesId = validUuid(request, reply, 'seriesId')
    if (!seriesId) return
    try {
      const data = await reels.getSeries(seriesId, request.auth?.actorId ?? null)
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not read series')
    }
  })

  app.patch('/v1/reels/series/:seriesId', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const seriesId = validUuid(request, reply, 'seriesId')
    if (!seriesId) return
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const data = await reels.updateSeries(auth.actorId, seriesId, {
        title: body.title as string | undefined,
        description: body.description as string | null | undefined,
        reelIds: body.reelIds as string[] | undefined,
      }, {requestId: request.id})
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not update series')
    }
  })

  app.delete('/v1/reels/series/:seriesId', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const seriesId = validUuid(request, reply, 'seriesId')
    if (!seriesId) return
    try {
      await reels.deleteSeries(auth.actorId, seriesId)
      return reply.send(successEnvelope({deleted: true}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not delete series')
    }
  })

  app.post('/v1/reels/series/:seriesId/items', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const seriesId = validUuid(request, reply, 'seriesId')
    if (!seriesId) return
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const data = await reels.addSeriesItem(auth.actorId, seriesId, {
        reelId: body.reelId as string,
        position: (body.position as number | null) ?? null,
      }, {requestId: request.id})
      return reply.code(201).send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not add to series')
    }
  })

  // Native client contract (modula-native PR 438): the client adds a reel
  // to a series at /reels instead of /items. Same behaviour as above.
  app.post('/v1/reels/series/:seriesId/reels', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const seriesId = validUuid(request, reply, 'seriesId')
    if (!seriesId) return
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const data = await reels.addSeriesItem(auth.actorId, seriesId, {
        reelId: body.reelId as string,
        position: (body.position as number | null) ?? null,
      }, {requestId: request.id})
      return reply.code(201).send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not add to series')
    }
  })

  app.delete('/v1/reels/series/:seriesId/items/:reelId', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const seriesId = validUuid(request, reply, 'seriesId')
    if (!seriesId) return
    const reelId = validReelId(request, reply, 'reelId')
    if (!reelId) return
    try {
      const data = await reels.removeSeriesItem(auth.actorId, seriesId, reelId)
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not remove from series')
    }
  })

  // -- Templates -------------------------------------------------------------

  app.post('/v1/reels/templates', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const data = await reels.createTemplate(auth.actorId, {
        title: body.title as string,
        description: (body.description as string | null) ?? null,
        clipCount: body.clipCount as number,
        clipDurationsMs: body.clipDurationsMs as number[],
        aspectRatio: (body.aspectRatio as string | null) ?? null,
        isPublic: body.isPublic as boolean | undefined,
      }, {requestId: request.id})
      return reply.code(201).send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not create template')
    }
  })

  app.get('/v1/reels/templates', feedConfig, async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, string>
    try {
      const data = await reels.listTemplates(request.auth?.actorId ?? null, query.mine === 'true')
      return reply.send(successEnvelope({items: data}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not list templates')
    }
  })

  app.get('/v1/reels/templates/:templateId', feedConfig, async (request, reply) => {
    const templateId = validUuid(request, reply, 'templateId')
    if (!templateId) return
    try {
      const data = await reels.getTemplate(templateId, request.auth?.actorId ?? null)
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not read template')
    }
  })

  app.patch('/v1/reels/templates/:templateId', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const templateId = validUuid(request, reply, 'templateId')
    if (!templateId) return
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const data = await reels.updateTemplate(auth.actorId, templateId, {
        title: body.title as string | undefined,
        description: body.description as string | null | undefined,
        isPublic: body.isPublic as boolean | undefined,
      })
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not update template')
    }
  })

  app.delete('/v1/reels/templates/:templateId', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const templateId = validUuid(request, reply, 'templateId')
    if (!templateId) return
    try {
      await reels.deleteTemplate(auth.actorId, templateId)
      return reply.send(successEnvelope({deleted: true}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not delete template')
    }
  })

  app.post('/v1/reels/templates/:templateId/use', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const templateId = validUuid(request, reply, 'templateId')
    if (!templateId) return
    try {
      const data = await reels.useTemplate(auth.actorId, templateId, {requestId: request.id})
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not use template')
    }
  })

  // -- Trial Reels -----------------------------------------------------------

  app.post('/v1/reels/:id/trial', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const id = validReelId(request, reply)
    if (!id) return
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const data = await reels.startTrial(auth.actorId, id, {
        durationHours: (body.durationHours as number | null) ?? null,
      }, {requestId: request.id})
      return reply.code(201).send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not start trial')
    }
  })

  app.get('/v1/reels/trials', feedConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      const data = await reels.listMyTrials(auth.actorId)
      return reply.send(successEnvelope({items: data}, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not list trials')
    }
  })

  app.post('/v1/reels/:id/trial/promote', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const id = validReelId(request, reply)
    if (!id) return
    try {
      const data = await reels.promoteTrial(auth.actorId, id, {requestId: request.id})
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not promote trial')
    }
  })

  app.post('/v1/reels/:id/trial/discard', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const id = validReelId(request, reply)
    if (!id) return
    try {
      const data = await reels.discardTrial(auth.actorId, id, {requestId: request.id})
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not discard trial')
    }
  })

  // -- Retention -------------------------------------------------------------

  app.post('/v1/reels/:id/views', feedConfig, async (request, reply) => {
    const id = validReelId(request, reply)
    if (!id) return
    const body = (request.body ?? {}) as Record<string, unknown>
    try {
      const data = await reels.recordView(id, request.auth?.actorId ?? null, {
        watchMs: body.watchMs as number,
        durationMs: body.durationMs as number,
      })
      return reply.code(201).send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not record view')
    }
  })

  app.get('/v1/reels/:id/retention', feedConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    const id = validReelId(request, reply)
    if (!id) return
    try {
      const data = await reels.getRetention(auth.actorId, id)
      return reply.send(successEnvelope(data, request.id))
    } catch (error: any) {
      return mapDomainError(reply, error, request.id, 'Could not read retention')
    }
  })
}
