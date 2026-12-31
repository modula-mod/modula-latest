import {Transform} from 'node:stream'
import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {GreenfieldSessionService} from '../../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../../transport/envelope.js'
import type {PaymentProvider} from './providers/types.js'
import {MonetisationService} from './service.js'

type Access = NonNullable<Awaited<ReturnType<GreenfieldSessionService['resolveAccess']>>>

/**
 * Creator monetisation routes (P2).
 *
 * Authenticated routes follow the settings-v2 shape (Bearer session,
 * envelope, the same known-error allowlist, mutations gated on
 * config.mutationsEnabled). The Stripe webhook is public by design —
 * Stripe cannot sign in — and is authenticated by HMAC over the raw
 * request body instead (see the preParsing tee below; the JSON parser
 * still sees the bytes, so the handler gets both the parsed event and
 * the raw body the signature covers).
 *
 * Premium interaction: these routes are NOT inside the
 * `config.premium.enabled` gate. Creator monetisation is its own
 * product; it works whether or not Premium is on.
 */
export async function registerMonetisationRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: Record<string, unknown>; writeConfig: Record<string, unknown>},
  options: {provider?: PaymentProvider} = {},
) {
  const service = new MonetisationService(db, config.monetisation, options.provider, config.adminHandles)
  const authenticate = async (request: any, reply: any) => {
    const header = request.headers.authorization
    const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
    if (!auth) reply.code(401).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
    return auth
  }
  const action = (handler: (auth: Access, request: any) => Promise<unknown>, opts: {mutation?: boolean; status?: number} = {}) => async (request: any, reply: any) => {
    const auth = await authenticate(request, reply)
    if (!auth) return
    try {
      if (opts.mutation && !config.mutationsEnabled) throw Object.assign(new Error('Changes are disabled right now'), {code: 'CAPABILITY_DISABLED'})
      return reply.code(opts.status ?? 200).header('Cache-Control', 'no-store').send(successEnvelope(await handler(auth, request), request.id))
    } catch (error: any) {
      const code = ['VALIDATION_FAILED', 'RATE_LIMITED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN', 'CAPABILITY_DISABLED', 'UNAUTHENTICATED'].includes(error?.code) ? error.code : 'SERVER_ERROR'
      const fieldErrors = code === 'VALIDATION_FAILED' && error?.field ? {[error.field]: error.message} : undefined
      if (code === 'SERVER_ERROR') request.log?.error({err: error}, 'monetisation request failed')
      return reply
        .code(statusForError(code))
        .send(failureEnvelope(code, code === 'SERVER_ERROR' ? 'Request failed' : error.message, request.id, {fieldErrors}))
    }
  }
  const context = (request: any) => ({requestId: request.id, correlationId: request.id})

  // Stripe webhooks need the raw body for HMAC verification. Tee the
  // request stream through a transform that records the bytes while
  // passing them to the JSON parser untouched.
  app.addHook('preParsing', async (request, _reply, payload) => {
    if (request.method !== 'POST' || request.url !== '/v1/monetisation/webhooks/stripe') return payload
    const chunks: Buffer[] = []
    const tee = new Transform({
      transform(chunk, _encoding, callback) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string))
        callback(null, chunk)
      },
      flush(callback) {
        ;(request as any).rawBody = Buffer.concat(chunks)
        callback()
      },
    })
    return payload.pipe(tee)
  })

  app.post('/v1/monetisation/webhooks/stripe', async (request: any, reply: any) => {
    const rawBody: Buffer | undefined = (request as any).rawBody
    if (!rawBody || rawBody.length === 0) {
      return reply.code(400).send(failureEnvelope('VALIDATION_FAILED', 'Missing request body', request.id))
    }
    const signature = request.headers['stripe-signature']
    if (!service.verifyWebhookSignature(rawBody, typeof signature === 'string' ? signature : undefined)) {
      return reply.code(400).send(failureEnvelope('VALIDATION_FAILED', 'Invalid webhook signature', request.id))
    }
    let event: unknown
    try {
      event = JSON.parse(rawBody.toString('utf8'))
    } catch {
      return reply.code(400).send(failureEnvelope('VALIDATION_FAILED', 'Webhook body is not valid JSON', request.id))
    }
    if (!event || typeof event !== 'object' || typeof (event as any).type !== 'string') {
      return reply.code(400).send(failureEnvelope('VALIDATION_FAILED', 'Webhook event type is required', request.id))
    }
    try {
      const result = await service.handleWebhookEvent(event as {type: string; livemode?: unknown; data?: {object?: Record<string, unknown>}}, context(request))
      return reply.send(successEnvelope(result, request.id))
    } catch (error: any) {
      if (error?.code === 'VALIDATION_FAILED') {
        // Fail-closed rejections (the webhook mode gate) are refusals,
        // not failures: log them as refusals and answer 400 so the
        // sender can see the event was refused, not lost.
        request.log?.warn({err: error, eventType: (event as any).type, livemode: (event as any).livemode}, 'stripe webhook rejected')
        return reply.code(400).send(failureEnvelope('VALIDATION_FAILED', error.message, request.id))
      }
      request.log?.error({err: error}, 'monetisation webhook failed')
      return reply.code(500).send(failureEnvelope('SERVER_ERROR', 'Request failed', request.id))
    }
  })

  app.get('/v1/creator/monetisation', routeConfig.profileConfig, action(auth => service.status(auth.accountId)))
  app.post('/v1/creator/monetisation/enable', routeConfig.writeConfig, action(auth => service.enableCreator(auth.accountId), {mutation: true, status: 201}))
  app.post('/v1/creator/payout-account', routeConfig.writeConfig, action((auth, request) => service.setPayoutAccount(auth.accountId, request.body ?? {}), {mutation: true, status: 201}))
  app.get('/v1/gifts', routeConfig.profileConfig, action(() => service.giftCatalogue()))

  app.post('/v1/posts/:postId/gifts', routeConfig.writeConfig, action((auth, request) => service.sendPostGift(auth.accountId, (request.params as {postId: string}).postId, request.body ?? {}, context(request)), {mutation: true, status: 201}))
  app.get('/v1/posts/:postId/gifts', routeConfig.profileConfig, action((_auth, request) => service.listPostGifts((request.params as {postId: string}).postId)))

  app.post('/v1/live/streams/:streamId/gifts', routeConfig.writeConfig, action((auth, request) => service.sendStreamGift(auth.accountId, (request.params as {streamId: string}).streamId, request.body ?? {}, context(request)), {mutation: true, status: 201}))

  app.post('/v1/creator/tips', routeConfig.writeConfig, action((auth, request) => service.sendTip(auth.accountId, request.body ?? {}, context(request)), {mutation: true, status: 201}))
  app.get('/v1/creator/tips', routeConfig.profileConfig, action((auth, request) => service.listTips(auth.accountId, request.query?.role)))

  app.post('/v1/creator/subscriptions', routeConfig.writeConfig, action((auth, request) => service.createSubscription(auth.accountId, request.body ?? {}, context(request)), {mutation: true, status: 201}))
  app.get('/v1/creator/subscriptions', routeConfig.profileConfig, action(auth => service.listSubscriptions(auth.accountId)))
  app.get('/v1/creator/subscribers', routeConfig.profileConfig, action(auth => service.listSubscribers(auth.accountId)))
  app.delete('/v1/creator/subscriptions/:subscriptionId', routeConfig.writeConfig, action((auth, request) => service.cancelSubscription(auth.accountId, (request.params as {subscriptionId: string}).subscriptionId, request.body ?? {}, context(request)), {mutation: true}))

  app.post('/v1/creator/payouts', routeConfig.writeConfig, action((auth, request) => service.requestPayout(auth.accountId, request.body ?? {}, context(request)), {mutation: true, status: 201}))
  // GET /v1/creator/payouts stays in settings-v2 (the ledger view);
  // it is extended there with payout requests, the threshold and the
  // provider status, so the ledger read has exactly one owner.
}
