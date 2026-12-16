import {createHash} from 'node:crypto'
import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {ChannelPortableFeedsService} from '../domains/channels/portable-feeds.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

/** If-None-Match per RFC 9110: a list, `*`, and weak validators all match weakly. */
function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false
  const candidates = (Array.isArray(header) ? header.join(',') : header).split(',').map(value => value.trim())
  return candidates.some(candidate => candidate === '*' || candidate.replace(/^W\//, '') === etag)
}

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

/**
 * Finds 990 + 579 (server slice). Broadcast channels are already public
 * reads, so the Atom address exposes nothing the public JSON read does
 * not; subscriptions, the OPML file, the import preview and the
 * background delta are primary-identity surfaces, matching the channel
 * follow precedent (a non-primary acting header is refused, not silently
 * applied to the primary).
 *
 * GET  /v1/channels/:channelId/feed.atom          public, ETag/304
 * GET  /v1/me/channel-subscriptions.opml          own subscriptions
 * POST /v1/me/channel-subscriptions/import/preview  classify, subscribe nothing
 * POST /v1/me/channel-subscriptions/import          confirm, re-checked server-side
 * GET  /v1/me/background-delta[?cursor=...]       compact cursor delta
 */
export async function registerChannelPortableFeedsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>; mutationsAllowed: boolean},
): Promise<void> {
  const feeds = new ChannelPortableFeedsService(db, config)

  const refuseActing = (request: any, actorId: string): boolean => {
    const raw = request.headers['x-acting-actor']
    const header = raw === undefined || raw === null ? null : String(raw).trim() || null
    return Boolean(header && header !== actorId)
  }
  const actingRefused = (reply: any, request: any) =>
    reply.code(statusForError('FORBIDDEN' as any)).send(failureEnvelope('FORBIDDEN' as any,
      'Channel subscriptions are primary-identity actions', request.id))

  app.get('/v1/channels/:channelId/feed.atom', options.feedConfig, async (request: any, reply: any) => {
    try {
      const {channelId} = request.params as {channelId: string}
      const atom = await feeds.atomFeed(channelId)
      if (atom === null) {
        return reply.code(statusForError('NOT_FOUND' as any))
          .send(failureEnvelope('NOT_FOUND' as any, 'Channel not found', request.id))
      }
      const etag = `"${createHash('sha256').update(atom).digest('hex')}"`
      // no-cache, not a freshness lifetime: a shared cache must
      // revalidate, so a deleted channel or message is gone on the
      // next request everywhere, not up to a minute later. The ETag
      // still makes an unchanged revalidation a bodyless 304.
      reply.header('ETag', etag).header('Cache-Control', 'public, no-cache')
      if (ifNoneMatchMatches(request.headers['if-none-match'], etag)) return reply.code(304).send()
      return reply.type('application/atom+xml; charset=utf-8').send(atom)
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to load channel feed')
    }
  })

  app.get('/v1/me/channel-subscriptions.opml', options.feedConfig, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (refuseActing(request, auth.actorId)) return actingRefused(reply, request)
    try {
      const exported = await feeds.exportOpml(auth.actorId)
      return reply
        .header('Content-Disposition', 'attachment; filename="modula-channel-subscriptions.opml"')
        .header('X-Modula-Subscriptions-Included', String(exported.included))
        .header('X-Modula-Subscriptions-Excluded', String(exported.excluded))
        .header('Cache-Control', 'private, no-store')
        .type('text/x-opml; charset=utf-8')
        .send(exported.opml)
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to export channel subscriptions')
    }
  })

  const importSchema = {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['opml'],
        properties: {opml: {type: 'string', minLength: 1, maxLength: 262_144}},
      },
    },
  }

  app.post('/v1/me/channel-subscriptions/import/preview', {...options.writeConfig, ...importSchema}, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (refuseActing(request, auth.actorId)) return actingRefused(reply, request)
    try {
      return reply.send(successEnvelope(await feeds.previewImport(auth.actorId, request.body?.opml), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to preview subscription import')
    }
  })

  app.post('/v1/me/channel-subscriptions/import', {...options.writeConfig, ...importSchema}, async (request: any, reply: any) => {
    if (!options.mutationsAllowed) {
      return reply.code(statusForError('CAPABILITY_DISABLED' as any))
        .send(failureEnvelope('CAPABILITY_DISABLED' as any, 'Mutations disabled', request.id))
    }
    const auth = requireCapability(request, reply, 'social:follow')
    if (!auth) return
    if (refuseActing(request, auth.actorId)) return actingRefused(reply, request)
    try {
      const result = await feeds.confirmImport(auth.accountId, auth.actorId, request.body?.opml, {requestId: request.id})
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to import channel subscriptions')
    }
  })

  app.get('/v1/me/background-delta', {
    ...options.feedConfig,
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {cursor: {type: 'string', maxLength: 512}},
      },
    },
  }, async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (refuseActing(request, auth.actorId)) return actingRefused(reply, request)
    try {
      const delta = await feeds.backgroundDelta(auth.actorId, request.query?.cursor ?? null)
      return reply.header('Cache-Control', 'private, no-store').send(successEnvelope(delta, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Failed to load background delta')
    }
  })
}
