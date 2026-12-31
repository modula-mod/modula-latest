import {request as httpRequest, createServer, type Server} from 'node:http'
import {afterEach, describe, expect, it} from 'vitest'
import {
  FEDERATION_INBOX_PATH,
  TRANSPORT_NONCE_HEADER,
  createFederationInboxHttpHandler,
  isRetryableRejectionReason,
  type FederationInboxHandler,
} from '@modula/greenfield-federation-delivery'

/**
 * The bounded HTTP edge in front of the unmounted inbox seam, over real
 * loopback HTTP. The seam handler is a recording stub here on purpose:
 * these tests prove what never reaches it. The two-Child integration proof
 * runs this same adapter in front of the real handler and store.
 */

const CAP = 1024
let server: Server | undefined

async function start(handler: FederationInboxHandler, bodyTimeoutMs = 2_000): Promise<number> {
  const edge = createFederationInboxHttpHandler({handler, maxEnvelopeBytes: CAP, bodyTimeoutMs})
  server = createServer((req, res) => void edge(req, res))
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('edge did not bind')
  return address.port
}

afterEach(async () => {
  if (!server) return
  server.closeAllConnections?.()
  await new Promise<void>(resolve => server!.close(() => resolve()))
  server = undefined
})

function recording() {
  const seen: Array<{rawBody: Buffer; contentType?: string; transportNonceHeader?: string}> = []
  const handler: FederationInboxHandler = async input => {
    seen.push(input)
    return {status: 200, body: {reason: 'SEEN', detail: String(input.rawBody.length)}}
  }
  return {seen, handler}
}

/** One raw request; `chunks` without Content-Length goes out chunked. */
function send(
  port: number,
  input: {method?: string; path?: string; headers?: Record<string, string>; chunks?: Buffer[]; end?: boolean},
): Promise<{status: number; body: {reason?: string; detail?: string}; headers: Record<string, unknown>}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {host: '127.0.0.1', port, method: input.method ?? 'POST', path: input.path ?? FEDERATION_INBOX_PATH, headers: input.headers},
      res => {
        const parts: Buffer[] = []
        res.on('data', chunk => parts.push(chunk as Buffer))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: (() => { try { return JSON.parse(Buffer.concat(parts).toString('utf8')) } catch { return {} } })() as {reason?: string; detail?: string},
            headers: res.headers,
          }),
        )
      },
    )
    req.on('error', reject)
    req.flushHeaders()
    for (const chunk of input.chunks ?? []) req.write(chunk)
    if (input.end !== false) req.end()
  })
}

describe('federation inbox HTTP edge', () => {
  it('passes a complete in-cap body and exactly the seam headers through', async () => {
    const {seen, handler} = recording()
    const port = await start(handler)
    const payload = Buffer.from(JSON.stringify({frame: 'x'.repeat(100)}))
    const response = await send(port, {
      headers: {'content-type': 'application/json', [TRANSPORT_NONCE_HEADER]: 'a'.repeat(22), 'content-length': String(payload.length)},
      chunks: [payload],
    })
    expect(response.status).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(seen).toHaveLength(1)
    expect(seen[0]!.rawBody.equals(payload)).toBe(true)
    expect(seen[0]!.contentType).toBe('application/json')
    expect(seen[0]!.transportNonceHeader).toBe('a'.repeat(22))
    // Exactly at the cap is in-cap.
    expect((await send(port, {chunks: [Buffer.alloc(CAP)]})).status).toBe(200)
  })

  it('refuses a declared oversize before the handler, however large the claim', async () => {
    const {seen, handler} = recording()
    const port = await start(handler)
    for (const declared of [String(CAP + 1), '99999999999999999999']) {
      const response = await send(port, {headers: {'content-length': declared}, chunks: [], end: false}).catch(
        () => null,
      )
      // Node may close a request whose declared body never arrives; what
      // must hold either way is that the handler saw nothing.
      if (response && declared === String(CAP + 1)) {
        expect(response.status).toBe(413)
        expect(response.body.reason).toBe('OVERSIZED')
      } else if (response) {
        // The HTTP parser itself may refuse an absurd length first.
        expect([400, 413]).toContain(response.status)
      }
    }
    expect(seen).toHaveLength(0)
  })

  it('never hands a chunked body past the cap to the handler', async () => {
    const {seen, handler} = recording()
    const port = await start(handler)
    const response = await send(port, {chunks: [Buffer.alloc(CAP), Buffer.alloc(64 * 1024), Buffer.alloc(64 * 1024)]})
    expect(response.status).toBe(413)
    expect(response.body.reason).toBe('OVERSIZED')
    expect(seen).toHaveLength(0)
    // An unfinished body gets the same verdict the moment it crosses
    // the cap. The 2s deadline makes this discriminating: waiting for
    // the end of a body the caller never ends could only produce a
    // BODY_TIMEOUT, and crossing the cap is already conclusive.
    const startedAt = Date.now()
    const unfinished = await send(port, {chunks: [Buffer.alloc(CAP), Buffer.alloc(1)], end: false})
    expect(unfinished.status).toBe(413)
    expect(unfinished.body.reason).toBe('OVERSIZED')
    expect(unfinished.headers.connection).toBe('close')
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(seen).toHaveLength(0)
  })

  it('answers a slow trickle with a retryable deadline refusal', async () => {
    const {seen, handler} = recording()
    const port = await start(handler, 100)
    const response = await send(port, {chunks: [Buffer.from('{"partial"')], end: false})
    expect(response.status).toBe(408)
    expect(response.body.reason).toBe('BODY_TIMEOUT')
    expect(isRetryableRejectionReason('BODY_TIMEOUT')).toBe(true)
    expect(seen).toHaveLength(0)
  })

  it('serves exactly one route and one method', async () => {
    const {seen, handler} = recording()
    const port = await start(handler)
    expect((await send(port, {path: `${FEDERATION_INBOX_PATH}?x=1`})).status).toBe(404)
    expect((await send(port, {path: '/v1/federation/inbox/'})).status).toBe(404)
    const wrongMethod = await send(port, {method: 'GET'})
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.allow).toBe('POST')
    expect(seen).toHaveLength(0)
  })

  it('keeps handler failure text off the wire and refuses unsafe caps and deadlines at construction', async () => {
    const port = await start(async () => {
      throw new Error('database password hunter2 at /srv/secret')
    })
    const response = await send(port, {chunks: [Buffer.from('{}')]})
    expect(response.status).toBe(500)
    expect(JSON.stringify(response.body)).not.toMatch(/hunter2|secret/)
    for (const maxEnvelopeBytes of [0, -1, 1.5, Number.NaN, 17 * 1024 * 1024]) {
      expect(() => createFederationInboxHttpHandler({handler: async () => ({status: 200, body: {reason: 'x', detail: 'y'}}), maxEnvelopeBytes})).toThrow(RangeError)
    }
    // A body deadline Node timers would overflow is refused the same
    // way: setTimeout accepts at most 2^31-1 ms, and anything larger
    // warns TimeoutOverflowWarning and runs after 1 ms, so a deadline
    // meant to be generous would refuse essentially every body as
    // timed out. Kept in this case so the CI two-Child proof's pinned
    // exact test count stays true.
    const handler = async () => ({status: 200, body: {reason: 'x', detail: 'y'}})
    for (const bodyTimeoutMs of [2_147_483_648, Number.MAX_SAFE_INTEGER]) {
      expect(() => createFederationInboxHttpHandler({handler, maxEnvelopeBytes: CAP, bodyTimeoutMs})).toThrow(RangeError)
    }
    expect(() =>
      createFederationInboxHttpHandler({handler, maxEnvelopeBytes: CAP, bodyTimeoutMs: 2_147_483_647}),
    ).not.toThrow()
  })
})
