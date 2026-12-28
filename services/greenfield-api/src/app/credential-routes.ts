import type {FastifyError, FastifyInstance} from 'fastify'
import {isRateLimitResponse} from './register-plugins.js'
import {failureEnvelope, statusForError} from '../transport/envelope.js'

/**
 * Routes whose responses can carry bearer credentials or one-time secrets:
 * access/refresh tokens, in-band verification or recovery tokens, TOTP
 * provisioning secrets, recovery codes and passkey/Apple challenges.
 * RFC 6749 §5.1: such responses must not be cached (#197).
 */
const CREDENTIAL_ROUTE_PREFIXES = ['/v1/sessions', '/v1/auth/'] as const
const CREDENTIAL_ROUTES = new Set([
  '/v1/accounts/register',
  '/v1/accounts/verify-email',
  '/v1/accounts/resend-verification',
  '/v1/accounts/forgot-password',
  '/v1/accounts/reset-password',
  '/v1/accounts/recovery/request',
  '/v1/accounts/recovery/complete',
])

/**
 * #198: credential routes that always require a JSON object body. A missing,
 * null or non-object body is a 400 VALIDATION_FAILED before the handler runs.
 * Routes whose body is optional (for example the passkey and Apple options routes)
 * are deliberately not listed.
 */
const BODY_REQUIRED_CREDENTIAL_ROUTES = new Set([
  '/v1/accounts/register',
  '/v1/accounts/verify-email',
  '/v1/accounts/resend-verification',
  '/v1/accounts/forgot-password',
  '/v1/accounts/reset-password',
  '/v1/accounts/recovery/request',
  '/v1/accounts/recovery/complete',
  '/v1/sessions',
  '/v1/sessions/refresh',
  '/v1/sessions/email-code/request',
  '/v1/sessions/email-code',
  '/v1/sessions/recovery-code',
  '/v1/sessions/passkey',
  '/v1/sessions/apple',
])

export function isCredentialRoute(routeUrl: string | undefined): boolean {
  if (!routeUrl) return false
  if (CREDENTIAL_ROUTES.has(routeUrl)) return true
  return CREDENTIAL_ROUTE_PREFIXES.some(prefix => routeUrl === prefix || routeUrl.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))
}

// Responses are private by default. Deliberately cacheable public feeds,
// legal content and immutable artifacts keep their route-owned cache policy.
export function registerCredentialResponseNoStore(app: FastifyInstance): void {
  app.addHook('onSend', async (request, reply, payload) => {
    const url = request.routeOptions?.url
    const sensitive = isCredentialRoute(url) || /^\/v1\/(?:admin|developer|publisher)(?:\/|$)/.test(url ?? '')
    if (sensitive || reply.statusCode >= 400 || reply.hasHeader('set-cookie')) {
      reply.header('Cache-Control', 'no-store')
      reply.header('Pragma', 'no-cache')
    } else if (!reply.hasHeader('cache-control')) {
      reply.header('Cache-Control', 'private, no-store')
    }
    return payload
  })
}

export function registerCredentialBodyRequired(app: FastifyInstance): void {
  app.addHook('preValidation', async (request, reply) => {
    if (request.method !== 'POST' || !BODY_REQUIRED_CREDENTIAL_ROUTES.has(request.routeOptions?.url ?? '')) return
    const body = request.body
    if (body === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) {
      return reply
        .code(statusForError('VALIDATION_FAILED'))
        .send(failureEnvelope('VALIDATION_FAILED', 'Request body must be a JSON object', request.id))
    }
  })
}

// Domain handlers own their documented responses. This final boundary handles
// parse errors and uncaught exceptions without echoing request or provider text.
export function registerCredentialBodyErrorEnvelope(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    return reply.code(404).send(failureEnvelope('NOT_FOUND', 'Route not found', request.id))
  })
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (isRateLimitResponse(error)) return reply.code(429).send(error)

    const status = error?.statusCode
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500) {
      const credentialBody = status === 400 && isCredentialRoute(request.routeOptions?.url)
        && ((typeof error.code === 'string' && error.code.startsWith('FST_ERR_CTP_')) || error instanceof SyntaxError)
      const message = credentialBody ? 'Request body must be a JSON object'
        : status === 413 ? 'Request body is too large'
        : status === 415 ? 'Unsupported content type'
        : 'Request could not be accepted'
      const code = status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'FORBIDDEN'
        : status === 404 ? 'NOT_FOUND' : status === 429 ? 'RATE_LIMITED' : 'VALIDATION_FAILED'
      return reply.code(status).send(failureEnvelope(code, message, request.id))
    }
    request.log.error({req: request, err: error}, 'unhandled request failure')
    const unavailable = status === 503
    return reply.code(unavailable ? 503 : 500).send(
      failureEnvelope('SERVER_ERROR', 'The request could not be completed', request.id, {retryable: unavailable}),
    )
  })
}
