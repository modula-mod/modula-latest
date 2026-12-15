import {createHmac} from 'node:crypto'
import {beforeEach, describe, expect, it, vi} from 'vitest'

/**
 * Find 155 slice A: a bot webhook is an account-controlled URL the server
 * POSTs a signed event to, so delivery must not be a blind SSRF.
 *
 * `node:dns` and `node:https` are stubbed, nothing else is: the real
 * `deliverBotWebhook`, the real `safeFetch` and the real address policy run.
 * The https stub behaves like Node where it matters — it calls the `lookup`
 * hook it was given for a hostname and skips it entirely for an IP literal,
 * which is exactly why a literal has to be refused before connecting. No
 * socket is opened and no name is really resolved.
 */

type StubResponse = {status: number; headers?: Record<string, string>; body?: string | Buffer; hang?: boolean}

const net = vi.hoisted(() => ({
  dns: new Map<string, Array<{address: string; family: number}>>(),
  requests: [] as Array<{options: Record<string, any>; body: string}>,
  connections: 0,
  response: null as StubResponse | null,
}))

vi.mock('node:dns', () => ({
  lookup: (hostname: string, options: any, callback: any) => {
    const entries = net.dns.get(String(hostname).toLowerCase())
    process.nextTick(() => {
      if (!entries) {
        callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {code: 'ENOTFOUND'}), [])
        return
      }
      if (options?.all) callback(null, entries)
      else callback(null, entries[0]!.address, entries[0]!.family)
    })
  },
}))

vi.mock('node:https', async () => {
  const {EventEmitter} = await import('node:events')
  return {
    request: (options: Record<string, any>, onResponse: (res: any) => void) => {
      const record = {options, body: ''}
      net.requests.push(record)
      const req: any = new EventEmitter()
      req.write = (chunk: unknown) => { record.body += String(chunk) }
      req.destroy = (error?: Error) => { if (error) req.emit('error', error) }
      req.end = () => {
        const serve = () => {
          net.connections += 1
          const spec: StubResponse = net.response ?? {status: 200, body: 'ok'}
          if (spec.hang) return
          const res: any = new EventEmitter()
          res.statusCode = spec.status
          res.headers = spec.headers ?? {}
          let destroyed = false
          res.destroy = () => { destroyed = true }
          onResponse(res)
          process.nextTick(() => {
            if (spec.body !== undefined) res.emit('data', Buffer.from(spec.body as any))
            if (!destroyed) res.emit('end')
          })
        }
        const host = String(options.hostname)
        // Node never calls the lookup hook for an IP literal.
        if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) {
          serve()
          return
        }
        options.lookup(host, {}, (error: Error | null) => {
          if (error) req.emit('error', error)
          else serve()
        })
      }
      return req
    },
  }
})

import {
  BOT_WEBHOOK_MAX_RESPONSE_BYTES,
  BOT_WEBHOOK_TIMEOUT_MS,
  MiniAppsBotsService,
  deliverBotWebhook,
  parseBotWebhookUrl,
} from '../src/domains/miniapps/service.js'
import {isBlockedIp} from '../src/security/ssrf.js'

const SECRET = 'find155-test-secret'
const bot = (webhook_url: string | null) => ({bot_id: 'bot-1', webhook_url, webhook_signing_secret: SECRET})
const event = {eventId: 'event-1', type: 'callback', payload: {data: 'héllo'}}

function refused(value: unknown): void {
  let thrown: any
  try { parseBotWebhookUrl(value) } catch (error) { thrown = error }
  expect(thrown, String(value)).toMatchObject({code: 'VALIDATION_FAILED'})
}

beforeEach(() => {
  net.dns.clear()
  net.dns.set('hooks.example.com', [{address: '1.1.1.1', family: 4}])
  net.dns.set('other.example.com', [{address: '1.0.0.1', family: 4}])
  net.requests.length = 0
  net.connections = 0
  net.response = null
})

describe('bot webhook URL parsing (create and update)', () => {
  it('stores the normalised https href, fragment dropped', () => {
    expect(parseBotWebhookUrl('https://Hooks.Example.com:443/hook?a=1#frag')).toBe('https://hooks.example.com/hook?a=1')
    expect(parseBotWebhookUrl('https://hooks.example.com')).toBe('https://hooks.example.com/')
    // Not resolved at store time: a name that does not exist yet is fine.
    expect(parseBotWebhookUrl('https://not-yet-registered.example.com/hook')).toContain('not-yet-registered')
  })

  it('rejects anything a prefix check would have waved through', () => {
    for (const value of [
      'https://',
      'https://exa mple.com/hook',
      'https://user:pass@hooks.example.com/hook',
      'http://hooks.example.com/hook',
      'ftp://hooks.example.com/hook',
      'not a url',
      '',
      42,
      null,
    ]) {
      refused(value)
    }
  })

  it('rejects private, loopback, link-local and metadata literals in every spelling', () => {
    for (const value of [
      'https://127.0.0.1/hook',
      'https://0x7f000001/hook',
      'https://2130706433/hook',
      'https://127.1/hook',
      'https://10.0.0.5/hook',
      'https://172.16.0.5/hook',
      'https://192.168.1.5/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:7f00:1]/hook',
      'https://[fe80::1]/hook',
      'https://[fd00::1]/hook',
      'https://[64:ff9b::a9fe:a9fe]/hook',
    ]) {
      refused(value)
    }
  })

  it('is the check createBot and updateBot actually run', async () => {
    const unreachable = new MiniAppsBotsService(null as any)
    await expect(
      unreachable.createBot('owner-1', {handle: 'valid_bot', displayName: 'Valid', webhookUrl: 'https://127.0.0.1/hook'}),
    ).rejects.toMatchObject({code: 'VALIDATION_FAILED'})

    const row = {bot_id: 'bot-1', owner_account_id: 'owner-1', status: 'active'}
    const db: any = {
      selectFrom: () => ({selectAll: () => ({where: () => ({executeTakeFirst: async () => row})})}),
      updateTable: () => { throw new Error('a refused webhook must never reach the update') },
    }
    await expect(
      new MiniAppsBotsService(db).updateBot('owner-1', 'bot-1', {webhookUrl: 'https://[::1]/hook'}),
    ).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
  })
})

describe('bot webhook delivery', () => {
  it('delivers a 2xx with the body and signature exactly as before', async () => {
    net.response = {status: 204, body: ''}
    await expect(deliverBotWebhook(bot('https://hooks.example.com/hook?a=1'), event)).resolves.toBe('delivered')

    expect(net.requests).toHaveLength(1)
    const {options, body} = net.requests[0]!
    const expectedBody = JSON.stringify({botId: 'bot-1', ...event})
    expect(body).toBe(expectedBody)
    expect(options.method).toBe('POST')
    expect(options.hostname).toBe('hooks.example.com')
    expect(options.path).toBe('/hook?a=1')
    expect(options.timeout).toBe(BOT_WEBHOOK_TIMEOUT_MS)
    expect(options.headers['content-type']).toBe('application/json')
    expect(options.headers['content-length']).toBe(String(Buffer.byteLength(expectedBody)))
    expect(options.headers['x-modula-bot-id']).toBe('bot-1')
    expect(options.headers['x-modula-signature']).toBe(
      createHmac('sha256', SECRET).update(expectedBody).digest('hex'),
    )
  })

  it('still delivers to a public IP literal and a public IPv6 answer', async () => {
    await expect(deliverBotWebhook(bot('https://1.1.1.1/hook'), event)).resolves.toBe('delivered')
    net.dns.set('hooks.example.com', [{address: '2606:4700:4700::1111', family: 6}])
    await expect(deliverBotWebhook(bot('https://hooks.example.com/hook'), event)).resolves.toBe('delivered')
    expect(net.connections).toBe(2)
  })

  it('refuses a stored private literal without opening a connection', async () => {
    // Rows written before this check existed, and any that get in another way.
    for (const url of [
      'https://127.0.0.1:8443/hook',
      'https://10.0.0.5/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/hook',
      'https://[::ffff:7f00:1]/hook',
      'https://[fd00::1]/hook',
    ]) {
      await expect(deliverBotWebhook(bot(url), event), url).resolves.toBe('failed')
    }
    expect(net.requests).toHaveLength(0)
    expect(net.connections).toBe(0)
  })

  it('refuses a hostname that resolves inward, even beside a public answer', async () => {
    net.dns.set('hooks.example.com', [{address: '10.0.0.5', family: 4}])
    await expect(deliverBotWebhook(bot('https://hooks.example.com/hook'), event)).resolves.toBe('failed')

    net.dns.set('hooks.example.com', [
      {address: '1.1.1.1', family: 4},
      {address: '169.254.169.254', family: 4},
    ])
    await expect(deliverBotWebhook(bot('https://hooks.example.com/hook'), event)).resolves.toBe('failed')

    net.dns.set('hooks.example.com', [{address: '::ffff:7f00:1', family: 6}])
    await expect(deliverBotWebhook(bot('https://hooks.example.com/hook'), event)).resolves.toBe('failed')
    expect(net.connections).toBe(0)
  })

  it('never follows a redirect, so the body and signature are never re-POSTed', async () => {
    net.response = {status: 302, headers: {location: 'https://other.example.com/hook'}, body: ''}
    await expect(deliverBotWebhook(bot('https://hooks.example.com/hook'), event)).resolves.toBe('failed')
    expect(net.requests).toHaveLength(1)
    expect(net.requests[0]!.options.hostname).toBe('hooks.example.com')
    expect(net.connections).toBe(1)

    net.response = {status: 307, headers: {location: 'https://127.0.0.1/hook'}, body: ''}
    await expect(deliverBotWebhook(bot('https://hooks.example.com/hook'), event)).resolves.toBe('failed')
    expect(net.requests).toHaveLength(2)
    expect(net.connections).toBe(2)

    net.response = {status: 302, body: ''}
    await expect(deliverBotWebhook(bot('https://hooks.example.com/hook'), event)).resolves.toBe('failed')
  })

  it('fails an oversized response and accepts one at the cap', async () => {
    net.response = {status: 200, body: Buffer.alloc(BOT_WEBHOOK_MAX_RESPONSE_BYTES + 1, 'x')}
    await expect(deliverBotWebhook(bot('https://hooks.example.com/hook'), event)).resolves.toBe('failed')

    net.response = {status: 200, body: Buffer.alloc(BOT_WEBHOOK_MAX_RESPONSE_BYTES, 'x')}
    await expect(deliverBotWebhook(bot('https://hooks.example.com/hook'), event)).resolves.toBe('delivered')
  })

  it('gives up on a silent endpoint at the total deadline', async () => {
    net.response = {status: 200, hang: true}
    const started = Date.now()
    await expect(deliverBotWebhook(bot('https://hooks.example.com/hook'), event)).resolves.toBe('failed')
    expect(Date.now() - started).toBeGreaterThanOrEqual(BOT_WEBHOOK_TIMEOUT_MS - 250)
  })

  it('fails invalid, non-https, unresolvable and non-2xx targets', async () => {
    await expect(deliverBotWebhook(bot('https://'), event)).resolves.toBe('failed')
    await expect(deliverBotWebhook(bot('http://hooks.example.com/hook'), event)).resolves.toBe('failed')
    await expect(deliverBotWebhook(bot('https://user:pass@hooks.example.com/hook'), event)).resolves.toBe('failed')
    await expect(deliverBotWebhook(bot(null), event)).resolves.toBe('failed')
    expect(net.requests).toHaveLength(0)

    await expect(deliverBotWebhook(bot('https://gone.example.com/hook'), event)).resolves.toBe('failed')
    expect(net.connections).toBe(0)

    net.response = {status: 500, body: 'no'}
    await expect(deliverBotWebhook(bot('https://hooks.example.com/hook'), event)).resolves.toBe('failed')
  })
})

describe('shared SSRF address policy', () => {
  it('parses IPv6 rather than matching prefixes', () => {
    for (const address of ['::', '::1', '[::1]', '::ffff:7f00:1', '::ffff:127.0.0.1', 'fe80::1', 'febf::1', 'fc00::1', 'fd12::1', 'ff02::1', '2001:db8::1', '2001::1', '2002:7f00:1::1', '64:ff9b::a9fe:a9fe', 'not:an:address']) {
      expect(isBlockedIp(address), address).toBe(true)
    }
    for (const address of ['2606:4700:4700::1111', '::ffff:101:101', '2002:101:101::1', '1.1.1.1']) {
      expect(isBlockedIp(address), address).toBe(false)
    }
  })
})
