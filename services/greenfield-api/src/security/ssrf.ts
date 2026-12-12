import {randomBytes} from 'node:crypto'
import * as dns from 'node:dns'
import type {IncomingHttpHeaders} from 'node:http'
import * as https from 'node:https'
import type {LookupAddress} from 'node:dns'

/**
 * SSRF-hardened outbound fetch used for anything that talks to a
 * user-controlled or third-party host (AT Protocol handle resolution, PDS /
 * authorization-server metadata, OAuth token endpoints, etc.).
 *
 * Guarantees:
 * - HTTPS only (no http:, no other schemes)
 * - Resolves the hostname ourselves and rejects private / loopback /
 *   link-local / cloud-metadata addresses BEFORE connecting, using the same
 *   resolved address for the actual TCP connection (no DNS-rebinding gap
 *   between the check and the connect)
 * - Manually revalidates every redirect hop (no automatic follow)
 * - Enforces a response size cap and a request timeout
 * - Optionally enforces an allowed content-type list
 */

export type SafeFetchOptions = {
  method?: string
  headers?: Record<string, string>
  body?: string | Buffer
  timeoutMs?: number
  maxRedirects?: number
  maxResponseBytes?: number
  allowedContentTypes?: string[]
  signal?: AbortSignal
}

export type SafeFetchResult = {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_REDIRECTS = 3
const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SsrfBlockedError'
  }
}

function ipv4ToInt(parts: number[]): number {
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0
}

function parseIpv4(address: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)
  if (!match) return null
  const parts = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])]
  if (parts.some(p => p > 255)) return null
  return parts
}

function isBlockedIpv4(address: string): boolean {
  const parts = parseIpv4(address)
  if (!parts) return false
  const value = ipv4ToInt(parts)
  const inRange = (base: string, prefix: number) => {
    const baseParts = parseIpv4(base)
    if (!baseParts) return false
    const baseValue = ipv4ToInt(baseParts)
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
    return (value & mask) === (baseValue & mask)
  }
  return (
    inRange('0.0.0.0', 8) || // "this network"
    inRange('10.0.0.0', 8) || // private
    inRange('100.64.0.0', 10) || // shared/CGNAT
    inRange('127.0.0.0', 8) || // loopback
    inRange('169.254.0.0', 16) || // link-local (includes 169.254.169.254 cloud metadata)
    inRange('172.16.0.0', 12) || // private
    inRange('192.0.0.0', 24) || // IETF protocol assignments
    inRange('192.0.2.0', 24) || // documentation (TEST-NET-1)
    inRange('192.168.0.0', 16) || // private
    inRange('198.18.0.0', 15) || // benchmarking
    inRange('198.51.100.0', 24) || // documentation (TEST-NET-2)
    inRange('203.0.113.0', 24) || // documentation (TEST-NET-3)
    inRange('224.0.0.0', 4) || // multicast
    inRange('240.0.0.0', 4) // reserved
  )
}

/** Eight 16-bit groups, or null. Handles brackets, `::`, and a dotted tail. */
function parseIpv6Groups(address: string): number[] | null {
  let normalized = address.trim().toLowerCase()
  if (normalized.startsWith('[') && normalized.endsWith(']')) normalized = normalized.slice(1, -1)
  if (normalized.includes('%')) return null // zone ids are never a public target
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':')
    if (lastColon < 0) return null
    const ipv4 = parseIpv4(normalized.slice(lastColon + 1))
    if (!ipv4) return null
    const hi = ((ipv4[0]! << 8) | ipv4[1]!).toString(16)
    const lo = ((ipv4[2]! << 8) | ipv4[3]!).toString(16)
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = normalized.split('::')
  if (halves.length > 2) return null
  const parseHalf = (half: string): number[] | null => {
    if (half === '') return []
    const groups: number[] = []
    for (const part of half.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null
      groups.push(parseInt(part, 16))
    }
    return groups
  }
  const head = parseHalf(halves[0]!)
  if (!head) return null
  if (halves.length === 1) return head.length === 8 ? head : null
  const tail = parseHalf(halves[1]!)
  if (!tail || head.length + tail.length > 7) return null
  return [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail]
}

function isBlockedIpv6(address: string): boolean {
  const groups = parseIpv6Groups(address)
  if (!groups) return true // fail closed on anything we cannot parse
  const [a, b, c, d, e, f, g, h] = groups as [number, number, number, number, number, number, number, number]
  const embeddedIpv4 = (hi: number, lo: number) =>
    isBlockedIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`)
  if (groups.every(group => group === 0)) return true // :: unspecified
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 && h === 1) return true // ::1
  // IPv4-mapped ::ffff:0:0/96 and deprecated IPv4-compatible ::/96. The URL
  // parser renders these in hex (::ffff:7f00:1), so a dotted-only check
  // would wave loopback straight through.
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0xffff || f === 0)) return embeddedIpv4(g, h)
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return embeddedIpv4(g, h) // NAT64 well-known
  if (a === 0x64 && b === 0xff9b && c === 1) return true // NAT64 local-use 64:ff9b:1::/48
  if (a === 0x100 && b === 0 && c === 0 && d === 0) return true // discard-only 100::/64
  if (a === 0x2001 && b === 0) return true // Teredo 2001::/32
  if (a === 0x2001 && b === 0xdb8) return true // documentation 2001:db8::/32
  if (a === 0x2002) return embeddedIpv4(b, c) // 6to4 embeds its IPv4 endpoint
  if ((a & 0xfe00) === 0xfc00) return true // unique local fc00::/7
  if ((a & 0xffc0) === 0xfe80) return true // link-local fe80::/10
  if ((a & 0xff00) === 0xff00) return true // multicast ff00::/8
  return false
}

export function isBlockedIp(address: string, family?: number): boolean {
  const resolvedFamily = family ?? (address.includes(':') ? 6 : 4)
  return resolvedFamily === 6 ? isBlockedIpv6(address) : isBlockedIpv4(address)
}

/** `URL.hostname` keeps the brackets on an IPv6 literal (`[::1]`). */
function urlHostname(url: URL): string {
  return url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname
}

function isIpLiteral(hostname: string): boolean {
  return parseIpv4(hostname) !== null || hostname.includes(':')
}

/**
 * Everything that can be decided without DNS: https only, no credentials, a
 * real hostname, and no blocked IP literal. This must run at connect time as
 * well as parse time — Node skips the `lookup` hook entirely for an IP
 * literal, so `safeLookup` alone never sees `https://127.0.0.1/`.
 */
function assertSafeTarget(url: URL): void {
  assertHttps(url)
  if (url.username || url.password) {
    throw Object.assign(new SsrfBlockedError('URL credentials are not allowed'), {code: 'FORBIDDEN'})
  }
  const hostname = urlHostname(url)
  if (hostname === '') {
    throw Object.assign(new SsrfBlockedError('Invalid URL'), {code: 'VALIDATION_FAILED'})
  }
  if (isIpLiteral(hostname) && isBlockedIp(hostname)) {
    throw Object.assign(new SsrfBlockedError('Blocked IP address'), {code: 'FORBIDDEN'})
  }
}

/**
 * Parse and syntax-check an https URL WITHOUT resolving it, for values stored
 * now and fetched later (a bot webhook, say). A hostname that does not resolve
 * yet is not an error here, and no lookup is spent on account input; the
 * resolution check that counts is the one `safeFetch` makes at connect time.
 */
export function validateHttpsUrlSyntax(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw Object.assign(new SsrfBlockedError('Invalid URL'), {code: 'VALIDATION_FAILED'})
  }
  assertSafeTarget(url)
  return url
}

export async function assertSafeHttpsUrl(rawUrl: string): Promise<URL> {
  const url = validateHttpsUrlSyntax(rawUrl)
  const hostname = urlHostname(url)
  if (isIpLiteral(hostname)) return url
  await new Promise<void>((resolve, reject) => {
    safeLookup(hostname, {}, err => {
      if (err) {
        reject(Object.assign(err instanceof Error ? err : new Error(String(err)), {code: 'FORBIDDEN'}))
        return
      }
      resolve()
    })
  })
  return url
}

export function safeLookup(
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
): void
export function safeLookup(
  hostname: string,
  options: dns.LookupOneOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void,
): void
export function safeLookup(
  hostname: string,
  options: dns.LookupOptions,
  callback: ((err: NodeJS.ErrnoException | null, address: string, family: number) => void)
    | ((err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void),
): void {
  const lookupOptions: dns.LookupAllOptions = {...options, all: true, verbatim: true}
  dns.lookup(hostname, lookupOptions, (err, addresses) => {
    const finishWithError = (error: NodeJS.ErrnoException) => {
      if (options.all) {
        const allCallback = callback as (err: NodeJS.ErrnoException, addresses: LookupAddress[]) => void
        allCallback(error, [])
      } else {
        const oneCallback = callback as (err: NodeJS.ErrnoException, address: string, family: number) => void
        oneCallback(error, '', 4)
      }
    }
    if (err) {
      finishWithError(err)
      return
    }
    const list = addresses as LookupAddress[]
    if (list.length === 0) {
      finishWithError(new Error(`No addresses resolved for ${hostname}`))
      return
    }
    for (const candidate of list) {
      if (isBlockedIp(candidate.address, candidate.family)) {
        finishWithError(new SsrfBlockedError(`Blocked outbound request to disallowed address ${candidate.address} for host ${hostname}`))
        return
      }
    }
    if (options.all) {
      const allCallback = callback as (err: null, addresses: LookupAddress[]) => void
      allCallback(null, list)
      return
    }
    const chosen = list[0]!
    const oneCallback = callback as (err: null, address: string, family: number) => void
    oneCallback(null, chosen.address, chosen.family)
  })
}

function assertHttps(url: URL): void {
  if (url.protocol !== 'https:') {
    throw new SsrfBlockedError(`Only https:// URLs are allowed, got ${url.protocol}`)
  }
}

async function performRequest(url: URL, options: SafeFetchOptions): Promise<{
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}> {
  assertSafeTarget(url)
  const hostname = urlHostname(url)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        method: options.method ?? 'GET',
        hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        headers: options.headers,
        lookup: safeLookup as unknown as typeof dns.lookup,
        timeout: timeoutMs,
      },
      res => {
        const contentType = res.headers['content-type']
        if (options.allowedContentTypes && options.allowedContentTypes.length > 0) {
          const matches = options.allowedContentTypes.some(allowed => (contentType ?? '').includes(allowed))
          if (!matches) {
            res.destroy()
            reject(new SsrfBlockedError(`Disallowed response content-type: ${contentType ?? 'unknown'}`))
            return
          }
        }
        const chunks: Buffer[] = []
        let received = 0
        res.on('data', (chunk: Buffer) => {
          received += chunk.length
          if (received > maxBytes) {
            res.destroy()
            reject(new SsrfBlockedError(`Response exceeded maximum allowed size of ${maxBytes} bytes`))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          resolve({status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks)})
        })
        res.on('error', reject)
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error(`Request to ${hostname} timed out after ${timeoutMs}ms`))
    })
    req.on('error', reject)
    if (options.signal) {
      if (options.signal.aborted) {
        req.destroy(new Error('Request aborted'))
      } else {
        options.signal.addEventListener('abort', () => req.destroy(new Error('Request aborted')), {once: true})
      }
    }
    if (options.body) req.write(options.body)
    req.end()
  })
}

/**
 * SSRF-safe fetch. Follows redirects manually (revalidating scheme + DNS on
 * every hop) up to `maxRedirects`.
 */
export async function safeFetch(url: string | URL, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  let current = typeof url === 'string' ? new URL(url) : url
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await performRequest(current, options)
    if (response.status >= 300 && response.status < 400 && response.headers.location) {
      if (hop === maxRedirects) {
        throw new SsrfBlockedError(`Exceeded maximum redirect count (${maxRedirects})`)
      }
      const next = new URL(response.headers.location, current)
      assertHttps(next)
      current = next
      continue
    }
    return {
      status: response.status,
      headers: response.headers as Record<string, string | string[] | undefined>,
      body: response.body,
    }
  }
  throw new SsrfBlockedError('Exceeded maximum redirect count')
}

/** Fetch-compatible adapter for libraries (e.g. @atproto/oauth-client-node) that accept a `fetch` override. */
export function createSafeFetchAdapter(defaults: SafeFetchOptions = {}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' || input instanceof URL ? new URL(input.toString()) : new URL(input.url)
    const headers: Record<string, string> = {}
    if (init?.headers) {
      const entries = init.headers instanceof Headers ? Array.from(init.headers.entries()) : Object.entries(init.headers)
      for (const [key, value] of entries) headers[key] = String(value)
    }
    const bodyText = typeof init?.body === 'string' ? init.body : undefined
    const result = await safeFetch(url, {
      ...defaults,
      method: init?.method ?? 'GET',
      headers,
      body: bodyText,
      signal: init?.signal ?? undefined,
    })
    const responseHeaders = new Headers()
    for (const [key, value] of Object.entries(result.headers)) {
      if (value === undefined) continue
      responseHeaders.set(key, Array.isArray(value) ? value.join(', ') : String(value))
    }
    return new Response(new Uint8Array(result.body), {status: result.status, headers: responseHeaders})
  }) as typeof fetch
}

/** Utility for tests: generates a random opaque value (used for state/nonce fixtures). */
export function randomOpaqueToken(byteLength = 32): string {
  return randomBytes(byteLength).toString('base64url')
}
