import dns from 'node:dns'
import {lookup} from 'node:dns/promises'
import net, {isIP} from 'node:net'

/**
 * SSRF protection for outbound calls the worker makes to PDS/AT Protocol
 * hosts. `pds_url` and DID-resolved service endpoints are actor-controlled
 * strings coming out of the database, so every outbound fetch must go
 * through this guard before touching the network — mirrors the policy in
 * services/api/src/security/ssrf.ts (kept as a separate, self-contained
 * copy here because the worker is an independently deployable process).
 */
const BLOCKED_IPV4_PREFIXES = [
  '0.',
  '10.',
  '127.',
  '169.254.',
  '192.168.',
  '192.0.0.',
  '192.0.2.',
  '198.51.100.',
  '203.0.113.',
  '224.',
  '240.',
]

function isPrivateIpv4(ip: string): boolean {
  if (BLOCKED_IPV4_PREFIXES.some(prefix => ip.startsWith(prefix))) return true
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(part => Number.isNaN(part))) return true
  if (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) return true
  if (parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127) return true
  if (ip === '255.255.255.255') return true
  return false
}

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase()
  return (
    normalized === '::1' ||
    normalized === '::' ||
    normalized.startsWith('fc') ||
    normalized.startsWith('fd') ||
    normalized.startsWith('fe80') ||
    normalized.startsWith('::ffff:127.') ||
    normalized.startsWith('::ffff:10.') ||
    normalized.startsWith('::ffff:192.168.')
  )
}

export function isBlockedIp(ip: string): boolean {
  const version = isIP(ip)
  if (version === 4) return isPrivateIpv4(ip)
  if (version === 6) return isPrivateIpv6(ip)
  return true
}

export class SsrfBlockedError extends Error {
  readonly code = 'SSRF_BLOCKED' as const
  constructor(message: string) {
    super(message)
    this.name = 'SsrfBlockedError'
  }
}

export async function assertSafePdsUrl(rawUrl: string, options: {allowPrivateNetworks?: boolean} = {}): Promise<URL> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new SsrfBlockedError('Invalid PDS URL')
  }
  if (url.protocol !== 'https:') {
    throw new SsrfBlockedError('Only HTTPS PDS URLs are allowed')
  }
  if (url.username || url.password) {
    throw new SsrfBlockedError('PDS URL must not contain credentials')
  }
  if (options.allowPrivateNetworks) return url

  const hostname = url.hostname
  if (hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new SsrfBlockedError('Blocked hostname')
  }
  if (isIP(hostname)) {
    if (isBlockedIp(hostname)) throw new SsrfBlockedError('Blocked IP address')
    return url
  }
  const records = await lookup(hostname, {all: true, verbatim: true})
  if (!records.length) throw new SsrfBlockedError('DNS resolution failed')
  for (const record of records) {
    if (isBlockedIp(record.address)) throw new SsrfBlockedError('DNS resolved to a blocked address')
  }
  return url
}

export type SafeFetchOptions = {
  allowPrivateNetworks?: boolean
  timeoutMs?: number
  maxBytes?: number
}

/**
 * A `fetch`-compatible function bound to SSRF checks, suitable for passing
 * into `@atproto/api`'s `AtpAgent` fetch handler / `AtpBaseClient` transport.
 */
export function createSafeFetch(options: SafeFetchOptions = {}): typeof fetch {
  const timeoutMs = options.timeoutMs ?? 10_000
  const maxBytes = options.maxBytes ?? 5_242_880
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    await assertSafePdsUrl(rawUrl, {allowPrivateNetworks: options.allowPrivateNetworks})
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(rawUrl, {...init, signal: controller.signal, redirect: 'error'})
      const contentLength = response.headers.get('content-length')
      if (contentLength && Number(contentLength) > maxBytes) {
        throw new SsrfBlockedError('Response too large')
      }
      return response
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * SSRF-safe DNS lookup, ported verbatim from the API's link-previews
 * `ssrf.ts` (`services/greenfield-api/src/domains/link-previews/ssrf.ts`).
 * The worker is an independently deployable process and cannot import API
 * code, so the lookup lives here as a self-contained copy (same rationale
 * as the PDS guard above). Pass it as the `lookup` option of a
 * `node:http`/`node:https` request and the IP that was checked is the IP
 * that gets connected to — no rebinding gap between a pre-check and the
 * fetch. Refuses blocked addresses, and refuses the whole lookup when ANY
 * resolved address is blocked (so a hostname that resolves to both a
 * public and a private address is never fetched).
 */
/** True for addresses an outbound fetcher must never reach (loopback, private, link-local, CGNAT, multicast, reserved). */
export function isBlockedAddress(address: string): boolean {
  let ip = address
  if (ip.startsWith('::ffff:')) ip = ip.slice(7)
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number) as [number, number]
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0)
      || (a === 198 && (b === 18 || b === 19))
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase()
    return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd')
      || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb')
      || v.startsWith('ff') || v.startsWith('64:ff9b') || v.startsWith('2001:db8')
  }
  return true
}

/** dns.lookup replacement that refuses blocked addresses, so the checked IP is the one connected to (no rebinding gap). */
export const safeLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, {...(options as dns.LookupOptions), all: true}, (error, addresses) => {
    if (error) return (callback as any)(error)
    const list = addresses as dns.LookupAddress[]
    const allowed = list.find(entry => !isBlockedAddress(entry.address))
    if (!allowed || list.some(entry => isBlockedAddress(entry.address))) {
      return (callback as any)(Object.assign(new Error('Blocked address'), {code: 'EBLOCKED'}))
    }
    if ((options as dns.LookupOptions)?.all) return (callback as any)(null, [allowed])
    return (callback as any)(null, allowed.address, allowed.family)
  })
}
