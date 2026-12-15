import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../config/index.js'
import {failureEnvelope} from '../transport/envelope.js'

export async function registerPlugins(app: FastifyInstance, config: AppConfig): Promise<void> {
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id)
  })

  await app.register(helmet, {
    global: true,
    contentSecurityPolicy: false,
  })

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, true)
        return
      }
      cb(null, config.allowedOrigins.includes(origin))
    },
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // Range/If-Range/If-None-Match so a browser player on an allowed origin
    // can seek; the exposed headers are the ones a player reads back.
    // X-Modula-Web-Session is the custom header the web cookie routes
    // require (see sessions/web-cookie.ts); allowing it in preflight is
    // what makes it a CSRF control rather than a decoration.
    allowedHeaders: ['Accept', 'Authorization', 'Content-Type', 'X-Request-Id', 'X-Modula-Request-Id', 'X-Modula-Web-Session', 'X-Attachment-Checksum', 'Range', 'If-Range', 'If-None-Match'],
    exposedHeaders: ['Accept-Ranges', 'Content-Range', 'Content-Length', 'ETag'],
    // Credentials only ever for the exact allowlisted origins above (the
    // origin function never reflects an unlisted origin and the config
    // refuses '*'), and only once a web session origin is configured.
    // The cookie itself is Path-scoped to /v1/sessions/web and those routes
    // additionally require the one exact web Origin, so no other allowlisted
    // origin can use it. Unconfigured deployments keep credentials off.
    credentials: Boolean(config.webSessionOrigin),
  })

  if (config.rateLimitEnabled) {
    await app.register(rateLimit, {
      global: false,
      keyGenerator: request => request.ip,
      errorResponseBuilder: (request, context) => {
        const envelope = failureEnvelope(
          'RATE_LIMITED',
          `Rate limit exceeded; retry after ${context.after}`,
          request.id,
          {retryable: true, details: {retryAfter: context.after, limit: context.max}},
        )
        // @fastify/rate-limit throws the builder result and Fastify derives the HTTP
        // response code from error.statusCode. Keep that transport hint available to
        // Fastify without leaking it as an undocumented public envelope field.
        Object.defineProperty(envelope, 'statusCode', {value: context.statusCode, enumerable: false})
        return envelope
      },
    })
  }
}
