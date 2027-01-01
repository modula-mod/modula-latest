import type {FastifyInstance, FastifyReply} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {resolveManageActingActor} from '../domains/company-pages/service.js'
import {DistributionService} from '../domains/distribution/service.js'
import {
  embeddingOrigin,
  renderIdentityCard,
  renderIdentitySitemap,
  renderPublicIdentityPage,
} from '../domains/distribution/public-identity.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

type RateConfig = Record<string, unknown>

function sendError(reply: FastifyReply, code: any, message: string, requestId: string) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId))
}

function mapError(reply: FastifyReply, error: unknown, requestId: string) {
  const code = (error as {code?: string})?.code
  if (code && ['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'].includes(code)) {
    return sendError(reply, code, (error as Error).message, requestId)
  }
  return sendError(reply, 'SERVER_ERROR', 'Distribution request failed', requestId)
}

const HTML_CSP = "default-src 'none'; img-src https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"

/**
 * Distribution routes (2026-12-12). Public HTML is served by the API
 * itself so the canonical URL is one that really answers; putting it
 * behind modula.digital is a deployment/proxy decision, not assumed
 * here. No cookies, no scripts except JSON-LD, no tracking.
 */
export async function registerDistributionRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean},
): Promise<void> {
  const distribution = new DistributionService(db)
  const {profileConfig, writeConfig, mutationsAllowed} = options
  // Crawlers and third-party pages get a tighter, explicit budget.
  const publicConfig = config.rateLimitEnabled
    ? {config: {rateLimit: {max: 60, timeWindow: '1 minute'}}}
    : {}
  const canonical = (handle: string) =>
    `https://modula.digital/@${encodeURIComponent(handle)}`
  const notFound = (reply: FastifyReply) =>
    reply.code(404).header('Cache-Control', 'no-store').type('text/plain; charset=utf-8').send('Not found')

  app.get('/public/identities/:handle', {
    ...publicConfig,
    schema: {params: {type: 'object', additionalProperties: false, required: ['handle'], properties: {handle: {type: 'string', minLength: 1, maxLength: 100}}}},
  }, async (request, reply) => {
    const {handle} = request.params as {handle: string}
    const identity = await distribution.publicIdentityByHandle(handle)
    if (!identity) return notFound(reply)
    return reply
      .header('Content-Security-Policy', `${HTML_CSP}; frame-ancestors 'none'`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Robots-Tag', identity.indexingOptIn ? 'index' : 'noindex')
      .header('Cache-Control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(renderPublicIdentityPage(identity, canonical(identity.handle)))
  })

  app.get('/sitemap-identities.xml', publicConfig, async (_request, reply) => {
    const entries = await distribution.sitemapEntries()
    return reply
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .type('application/xml; charset=utf-8')
      .send(renderIdentitySitemap(entries.map(e => ({url: canonical(e.handle), lastModified: e.lastModified}))))
  })

  app.get('/public/embeds/identity-card/:token', {
    ...publicConfig,
    schema: {params: {type: 'object', additionalProperties: false, required: ['token'], properties: {token: {type: 'string', minLength: 10, maxLength: 200}}}},
  }, async (request, reply) => {
    const {token} = request.params as {token: string}
    const origin = embeddingOrigin({origin: request.headers.origin, referer: request.headers.referer})
    const resolved = await distribution.resolveEmbed(token, origin)
    if (!resolved) return notFound(reply)
    // Helmet defaults (X-Frame-Options SAMEORIGIN, CORP same-origin) would
    // block the very iframe the owner allowlisted; frame-ancestors governs.
    reply.removeHeader('x-frame-options')
    return reply
      .header('Cross-Origin-Resource-Policy', 'cross-origin')
      .header('Content-Security-Policy', `${HTML_CSP}; frame-ancestors ${resolved.allowedOrigins.join(' ')}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Robots-Tag', 'noindex')
      .header('Cache-Control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(renderIdentityCard(resolved.identity, canonical(resolved.identity.handle)))
  })

  app.get('/v1/me/public-identity', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await distribution.settings(await resolveManageActingActor(db, auth.accountId, request.headers['x-acting-actor'], auth.actorId)), request.id))
    } catch (error) { return mapError(reply, error, request.id) }
  })

  app.put('/v1/me/public-identity', {
    ...writeConfig,
    schema: {body: {type: 'object', additionalProperties: false, required: ['indexingOptIn'], properties: {indexingOptIn: {type: 'boolean'}}}},
  }, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {indexingOptIn} = request.body as {indexingOptIn: boolean}
      return reply.send(successEnvelope(await distribution.setIndexingOptIn(await resolveManageActingActor(db, auth.accountId, request.headers['x-acting-actor'], auth.actorId), indexingOptIn), request.id))
    } catch (error) { return mapError(reply, error, request.id) }
  })

  app.post('/v1/me/public-identity/embeds', {
    ...writeConfig,
    schema: {body: {type: 'object', additionalProperties: false, required: ['allowedOrigins'], properties: {
      allowedOrigins: {type: 'array', minItems: 1, maxItems: 10, items: {type: 'string', maxLength: 300}},
      expiresInDays: {type: 'integer', minimum: 1, maximum: 365},
    }}},
  }, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const body = request.body as {allowedOrigins: string[]; expiresInDays?: number}
      const embed = await distribution.createEmbed(await resolveManageActingActor(db, auth.accountId, request.headers['x-acting-actor'], auth.actorId), body.allowedOrigins, body.expiresInDays ?? 90)
      return reply.code(201).header('Cache-Control', 'no-store').send(successEnvelope({
        ...embed,
        embedUrl: `${config.publicApiUrl.replace(/\/$/, '')}/public/embeds/identity-card/${embed.token}`,
      }, request.id))
    } catch (error) { return mapError(reply, error, request.id) }
  })

  app.get('/v1/me/public-identity/embeds', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope({embeds: await distribution.listEmbeds(await resolveManageActingActor(db, auth.accountId, request.headers['x-acting-actor'], auth.actorId))}, request.id))
    } catch (error) { return mapError(reply, error, request.id) }
  })

  app.delete('/v1/me/public-identity/embeds/:id', {
    ...writeConfig,
    schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: {type: 'string', format: 'uuid'}}}},
  }, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      await distribution.revokeEmbed(await resolveManageActingActor(db, auth.accountId, request.headers['x-acting-actor'], auth.actorId), (request.params as {id: string}).id)
      return reply.code(204).send()
    } catch (error) { return mapError(reply, error, request.id) }
  })
}
