import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../config/index.js'
import {failureEnvelope} from '../transport/envelope.js'

// Only errors actually emitted by the limiter may carry its public envelope.
const limits = new WeakSet<object>()
export function isRateLimitResponse(value: unknown): boolean {
  return typeof value === 'object' && value !== null && limits.has(value)
}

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
    allowedHeaders: ['Accept', 'Authorization', 'Content-Type', 'X-Request-Id', 'X-Modula-Request-Id', 'X-Attachment-Checksum', 'Range', 'If-Range', 'If-None-Match'],
    exposedHeaders: ['Accept-Ranges', 'Content-Range', 'Content-Length', 'ETag'],
    credentials: false,
  })

  if (config.rateLimitEnabled) {
    await app.register(rateLimit, {
      // Preserve explicit route budgets. Unconfigured routes get a bounded
      // fallback per IP and route template, independent of path parameters.
      global: true,
      max: 120,
      timeWindow: '1 minute',
      keyGenerator: request => request.routeOptions.config.rateLimit
        ? request.ip
        : JSON.stringify([request.ip, request.routeOptions.url]),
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
        limits.add(envelope)
        return envelope
      },
    })
  }
}
