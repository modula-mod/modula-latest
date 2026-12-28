import Fastify, {type FastifyInstance} from 'fastify'
import {afterEach, describe, expect, it} from 'vitest'
import {loadConfig, parseAllowedOrigins, trustedProxyNetworks, type AppConfig} from '../src/config/env.js'
import {requestIdFromHeaders} from '../src/app/create-server.js'
import {registerCredentialBodyErrorEnvelope, registerCredentialResponseNoStore} from '../src/app/credential-routes.js'
import {registerPlugins} from '../src/app/register-plugins.js'
import {apiLoggerOptions} from '../src/observability/logger.js'

const servers: FastifyInstance[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
})

async function server() {
  const events: string[] = []
  const app = Fastify({
    bodyLimit: 256,
    logger: {...apiLoggerOptions({logLevel: 'info'}), stream: {write: (line: string) => { events.push(line) }}},
    genReqId: request => requestIdFromHeaders(request.headers),
  })
  servers.push(app)
  await registerPlugins(app, {allowedOrigins: ['https://sign.modula.digital'], rateLimitEnabled: true} as AppConfig)
  registerCredentialResponseNoStore(app)
  registerCredentialBodyErrorEnvelope(app)
  app.get('/reports/:id', async request => {
    const err = Object.assign(new Error('PRIVATE_DOCUMENT'), {code: '23505', detail: 'PRIVATE_SQL'})
    request.log.error({err, token: 'PRIVATE_TOKEN', nested: {smtpPassword: 'PRIVATE_SMTP'}}, 'report failed')
    request.log.error(err)
    throw err
  })
  app.post('/data', request => Promise.resolve(request.body))
  app.get('/data', async () => ({status: 'ok'}))
  app.get('/assets', async (_, reply) => reply.header('Cache-Control', 'public, max-age=60').send('asset'))
  app.get('/cookie', async (_, reply) => reply.header('Cache-Control', 'public').header('Set-Cookie', 'test=1').send('cookie'))
  app.get('/v1/admin/queue', async (_, reply) => reply.header('Cache-Control', 'public').send('private'))
  app.get('/limited', {config: {rateLimit: {max: 1, timeWindow: '1 minute'}}}, async () => 'ok')
  app.get('/invalid', async () => { throw {statusCode: 429, message: 'PRIVATE_INTERNAL'} })
  return {app, events}
}

describe('GreenField HTTP defaults', () => {
  it('keeps only the route template, correlation, status, timing and safe error fields', async () => {
    const {app, events} = await server()
    const result = await app.inject({
      url: '/reports/PRIVATE_VALUE?token=PRIVATE_QUERY',
      headers: {authorization: 'Bearer PRIVATE_BEARER', cookie: 'token=PRIVATE_COOKIE', 'x-request-id': 'test-req-1'},
    })
    expect(result.statusCode).toBe(500)
    expect(result.json()).toMatchObject({ok: false, error: {code: 'SERVER_ERROR', requestId: 'test-req-1'}})
    expect(result.body).not.toContain('PRIVATE_')
    expect(result.headers['cache-control']).toBe('no-store')
    expect(events.join('')).not.toContain('PRIVATE_')
    const rows = events.map(line => JSON.parse(line))
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({reqId: 'test-req-1', req: {method: 'GET', route: '/reports/:id'}}),
      expect.objectContaining({msg: 'report failed', err: {code: '23505'}}),
      expect.objectContaining({msg: 'request completed', res: {statusCode: 500}, responseTime: expect.any(Number)}),
    ]))
  })

  it('omits unrecognized URLs and thrown object contents from errors and logs', async () => {
    const {app, events} = await server()
    const missing = await app.inject({url: '/PRIVATE_PATH?a=PRIVATE_QUERY'})
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('NOT_FOUND')
    const invalid = await app.inject({url: '/invalid'})
    expect(invalid.statusCode).toBe(429)
    expect(invalid.json().error.code).toBe('RATE_LIMITED')
    expect([invalid.body, missing.body, ...events].join('')).not.toContain('PRIVATE_')
  })

  it('sends bounded parser failures without reflecting input or mutating HTTP status', async () => {
    const {app, events} = await server()
    for (const [type, payload, expected] of [
      ['application/json', 'PRIVATE_BODY', 400],
      ['application/json', 'PRIVATE_BODY'.repeat(60), 413],
      ['application/x-test', 'PRIVATE_BODY', 415],
    ] as const) {
      const result = await app.inject({url: '/data', method: 'POST', headers: {'content-type': type}, payload})
      expect(result.statusCode).toBe(expected)
      expect(result.json()).toMatchObject({ok: false, error: {code: 'VALIDATION_FAILED'}})
      expect(result.headers['cache-control']).toBe('no-store')
      expect([result.body, ...events].join('')).not.toContain('PRIVATE_')
    }
  })

  it('defaults to no-store, retains explicit public caches and overrides cookies and administrative responses', async () => {
    const {app} = await server()
    for (const url of ['/data', '/cookie', '/v1/admin/queue']) {
      expect((await app.inject({url})).headers['cache-control']).toContain('no-store')
    }
    expect((await app.inject({url: '/assets'})).headers['cache-control']).toBe('public, max-age=60')
  })

  it('uses the fallback on a new route and keeps the tighter explicit budget and retry metadata', async () => {
    const {app} = await server()
    const data = await app.inject({url: '/data'})
    expect(data.headers['x-ratelimit-limit']).toBe('120')
    expect((await app.inject({url: '/limited'})).statusCode).toBe(200)
    const result = await app.inject({url: '/limited'})
    expect(result.statusCode).toBe(429)
    expect(result.json().error).toMatchObject({code: 'RATE_LIMITED', retryable: true, details: {limit: 1}})
    expect(result.json()).not.toHaveProperty('statusCode')
    expect(Number(result.headers['retry-after'])).toBeGreaterThan(0)
    expect(result.headers['cache-control']).toBe('no-store')
  })

  it('limits forwarded address handling to the configured peers and stops at the first untrusted address', async () => {
    expect(trustedProxyNetworks(false)).toBe(false)
    expect(trustedProxyNetworks(true)).toEqual(['127.0.0.1/32', '::1/128'])
    for (const value of ['*', '', '::/0', '0.0.0.0/0', '192.0.2.0/33', '::1/129', 'example.com', '192.0.2.1/32/foo']) {
      expect(() => trustedProxyNetworks(true, value)).toThrow(/MODULA_TRUSTED_PROXY_CIDRS/)
    }
    const app = Fastify({trustProxy: trustedProxyNetworks(true, '127.0.0.1,192.0.2.0/24')})
    servers.push(app)
    app.get('/test', async request => ({ip: request.ip}))
    const headers = {'x-forwarded-for': '203.0.113.1,198.51.100.10,192.0.2.2'}
    expect((await app.inject({url: '/test', remoteAddress: '127.0.0.1', headers})).json().ip).toBe('198.51.100.10')
    expect((await app.inject({url: '/test', remoteAddress: '198.51.100.11', headers})).json().ip).toBe('198.51.100.11')
  })

  it('refuses production startup with rate limits disabled', () => {
    expect(() => loadConfig({
      NODE_ENV: 'production', MODULA_ENVIRONMENT: 'production', MODULA_RATE_LIMIT_ENABLED: 'false',
      MODULA_DATABASE_URL: 'postgresql://db.local/example', MODULA_ALLOWED_ORIGINS: 'https://modula.digital',
      MODULA_PUBLIC_API_URL: 'https://api.modula.digital', MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    })).toThrow(/production requires rate limiting/)
  })

  it('keeps production listeners on loopback or the explicitly enabled Docker bind', () => {
    const env = {
      NODE_ENV: 'production', MODULA_ENVIRONMENT: 'production', MODULA_ALLOW_DOCKER_BIND: 'true', MODULA_PREVIEW_WRITES_ENABLED: 'false',
      MODULA_DATABASE_URL: 'postgresql://db.local/example', MODULA_ALLOWED_ORIGINS: 'https://modula.digital',
      MODULA_PUBLIC_API_URL: 'https://api.modula.digital', MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    }
    for (const host of ['::', '192.0.2.1', 'api.example.test']) {
      expect(() => loadConfig({...env, MODULA_API_HOST: host})).toThrow(/loopback/)
    }
    expect(() => loadConfig({...env, MODULA_API_HOST: '0.0.0.0', MODULA_ALLOW_DOCKER_BIND: 'false'})).toThrow(/loopback/)
    expect(() => loadConfig({...env, MODULA_ENVIRONMENT: 'development',
      GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES: 'true'})).toThrow(/only valid in development/)
  })

  it('accepts explicit origins only and never echoes rejected origins', async () => {
    for (const origin of ['null', '*', 'https://*.test', '  , ', 'file:///path', 'https://test/admin', 'https://a@b', 'https://test?key=abc', 'https://test#section']) {
      expect(() => parseAllowedOrigins(origin)).toThrow(/origin list/)
    }
    expect(parseAllowedOrigins('https://SIGN.modula.digital:443/,https://sign.modula.digital,http://localhost:8000'))
      .toEqual(['https://sign.modula.digital', 'http://localhost:8000'])
    const {app} = await server()
    for (const origin of ['null', 'https://example.test', 'https://sign.modula.digital']) {
      const res = await app.inject({url: '/data', headers: {origin}})
      expect(res.headers['access-control-allow-origin']).toBe(origin === 'https://sign.modula.digital' ? origin : undefined)
    }
  })
})
