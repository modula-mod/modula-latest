import {randomUUID} from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import {XMLParser} from 'fast-xml-parser'
import type {ModulaWorkerDb} from '../database.js'
import {isBlockedAddress, safeLookup} from '../bridges/atproto/ssrf-guard.js'

/**
 * Week Summary news feed — RSS ingestion (worker only, never the API).
 *
 * The worker fetches exactly the configured allowlist
 * (`MODULA_NEWS_SOURCES`, see `./sources.js` — BBC only by default),
 * parses each RSS 2.0 feed, and upserts rows into `greenfield_news_items`
 * (migration 132) keyed by `(source_id, guid)`. Only the headline +
 * plain-text one-line description are stored — tags are stripped, never
 * publisher HTML, never full article text; the client links out to `url`.
 * Items older than `NEWS_RETENTION_DAYS` are pruned each pass.
 *
 * Fetch reuses the link-previews SSRF shape: `safeLookup` (ported into
 * `bridges/atproto/ssrf-guard.ts` from the API's link-previews `ssrf.ts`
 * because the worker is an independently deployable process and cannot
 * import API code) binds the DNS-checked IP to the connection, plus a
 * timeout, a response size cap, and same-host-only redirects. No new HTTP
 * client is invented here — plain `node:http`/`node:https` like the
 * link-preview fetcher.
 */

export const NEWS_INGEST_INTERVAL_MS = 15 * 60 * 1000
export const NEWS_RETENTION_DAYS = 14
export const NEWS_FETCH_TIMEOUT_MS = 10_000
export const NEWS_MAX_BYTES = 2 * 1024 * 1024
const NEWS_MAX_REDIRECTS = 3
const MAX_TITLE_CHARS = 300
const MAX_DESCRIPTION_CHARS = 1000
const MAX_URL_CHARS = 2048

export type ParsedNewsItem = {
  sourceId: string
  guid: string
  title: string
  description: string
  url: string
  imageUrl: string | null
  publishedAt: Date
  fetchedAt: Date
}

export type NewsSourceResult = {
  sourceId: string
  fetched: number
  inserted: number
  updated: number
  errors: string[]
}

export type NewsIngestSummary = {
  sources: NewsSourceResult[]
  pruned: number
  /** True when the allowlist is empty: nothing was fetched or pruned. */
  disabled: boolean
}

const stripTags = (value: string): string =>
  value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (match, n: string) => {
      const code = Number(n) % 0x110000
      return code >= 0xd800 && code <= 0xdfff ? match : String.fromCodePoint(code)
    })
    .replace(/\s+/g, ' ')
    .trim()

const clip = (value: string, max: number): string => (value.length > max ? value.slice(0, max) : value)

/** A parsed tag value: a plain string, or an object when the tag carries attributes (`#text` holds the body). */
function textValue(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const text = (value as Record<string, unknown>)['#text']
    if (typeof text === 'string') return text
  }
  return null
}

function attrUrl(value: unknown, requireTypePrefix?: string): string | null {
  if (!value || typeof value !== 'object') return null
  const obj = value as Record<string, unknown>
  const candidates = Array.isArray(value) ? value : [obj]
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue
    if (requireTypePrefix) {
      const type = (candidate as Record<string, unknown>)['@_type']
      if (typeof type !== 'string' || !type.startsWith(requireTypePrefix)) continue
    }
    const raw = (candidate as Record<string, unknown>)['@_url']
    if (typeof raw !== 'string') continue
    try {
      const url = new URL(raw.trim())
      if (url.protocol === 'https:') return url.toString()
    } catch {
      // Not a URL — ignore this candidate.
    }
  }
  return null
}

/**
 * Parse one RSS 2.0 document into plain-text items. Items without a title
 * or without a link (and therefore no guid) are skipped — there is nothing
 * to show or link to. A missing/unparseable `pubDate` falls back to the
 * fetch time so the item still appears (newest first) instead of vanishing.
 * An unparseable document throws: the caller records it as a per-source
 * error and moves on to the next source.
 */
export function parseRssXml(xml: string, sourceId: string, now: Date = new Date()): ParsedNewsItem[] {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    isArray: name => name === 'item',
    parseTagValue: false,
    trimValues: true,
    processEntities: true,
  })
  let parsed: unknown
  try {
    parsed = parser.parse(xml)
  } catch (error) {
    throw new Error(`Unparseable RSS from ${sourceId}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const channel = (parsed as {rss?: {channel?: unknown}})?.rss?.channel
  if (!channel || typeof channel !== 'object') throw new Error(`No RSS channel in feed from ${sourceId}`)
  const rawItems = (channel as Record<string, unknown>)['item']
  if (!Array.isArray(rawItems)) return []
  const items: ParsedNewsItem[] = []
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue
    const row = raw as Record<string, unknown>
    const title = textValue(row['title'])
    const link = textValue(row['link'])
    const guid = textValue(row['guid']) ?? link
    if (!title || !guid || !link) continue
    const publishedRaw = textValue(row['pubDate'])
    const published = publishedRaw ? new Date(publishedRaw) : new Date(now)
    const publishedAt = Number.isNaN(published.getTime()) ? new Date(now) : published
    items.push({
      sourceId,
      guid: clip(guid.trim(), MAX_URL_CHARS),
      title: clip(stripTags(title), MAX_TITLE_CHARS),
      description: clip(stripTags(textValue(row['description']) ?? ''), MAX_DESCRIPTION_CHARS),
      url: clip(link.trim(), MAX_URL_CHARS),
      imageUrl: attrUrl(row['media:thumbnail']) ?? attrUrl(row['enclosure'], 'image/'),
      publishedAt,
      fetchedAt: new Date(now),
    })
  }
  return items
}

type FetchOnceResult = {status: number; location?: string; body: Buffer}

function fetchOnce(url: URL, timeoutMs: number, maxBytes: number): Promise<FetchOnceResult> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http
    const request = client.request(
      url,
      {
        method: 'GET',
        lookup: safeLookup,
        timeout: timeoutMs,
        headers: {
          'user-agent': 'ModulaNewsIngest/1.0 (+https://modula.digital)',
          accept: 'application/rss+xml, application/xml, text/xml, */*;q=0.1',
        },
      },
      response => {
        const status = response.statusCode ?? 0
        if (status >= 300 && status < 400) {
          response.resume()
          return resolve({status, location: response.headers.location, body: Buffer.alloc(0)})
        }
        let size = 0
        const chunks: Buffer[] = []
        let failed = false
        response.on('data', (chunk: Buffer) => {
          if (failed) return
          size += chunk.length
          if (size > maxBytes) {
            failed = true
            response.destroy()
            reject(Object.assign(new Error(`RSS response from ${url.hostname} exceeds ${maxBytes} bytes`), {code: 'ERESPONSETOOLARGE'}))
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => {
          if (!failed) resolve({status, body: Buffer.concat(chunks)})
        })
        response.on('error', error => {
          if (!failed) reject(error)
        })
      },
    )
    request.on('timeout', () => request.destroy(Object.assign(new Error(`Timed out fetching ${url.toString()}`), {code: 'ETIMEDOUT'})))
    request.on('error', reject)
    request.end()
  })
}

/**
 * Pre-flight host check. Node bypasses a custom `lookup` entirely for IP
 * literals and `localhost`, so the `safeLookup` hook alone cannot protect
 * those — the same reason the link-preview fetcher checks the host in
 * `normaliseUrl` before requesting. DNS hostnames are still protected by
 * the `safeLookup` hook in `fetchOnce` below.
 */
function assertSafeFeedHost(url: URL): void {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host) && isBlockedAddress(host)) throw new Error('Blocked address')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.')) {
    throw new Error('Blocked address')
  }
}

/**
 * Fetch one feed's RSS XML. Follows up to `NEWS_MAX_REDIRECTS` redirects,
 * but only to the same host: a feed that redirects elsewhere is not
 * followed (fail closed — the allowlist names hosts, not redirect targets).
 * Rejects on non-200, timeout, oversize body, or a blocked (SSRF) address.
 */
export async function fetchRssXml(
  rawUrl: string,
  options: {timeoutMs?: number; maxBytes?: number} = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? NEWS_FETCH_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? NEWS_MAX_BYTES
  let url = new URL(rawUrl)
  assertSafeFeedHost(url)
  for (let hop = 0; hop <= NEWS_MAX_REDIRECTS; hop += 1) {
    const {status, location, body} = await fetchOnce(url, timeoutMs, maxBytes)
    if (status >= 300 && status < 400) {
      if (!location) throw new Error(`Redirect without location from ${url.toString()}`)
      const next = new URL(location, url)
      if (next.hostname !== url.hostname) {
        throw new Error(`RSS redirect from ${url.hostname} to ${next.hostname} refused (allowlist is per-host)`)
      }
      url = next
      continue
    }
    if (status !== 200) throw new Error(`RSS fetch from ${url.toString()} failed with HTTP ${status}`)
    return body.toString('utf8')
  }
  throw new Error(`Too many redirects fetching ${rawUrl}`)
}

/** Delete items whose `published_at` is older than the retention window. Returns the pruned row count. */
export async function pruneNewsItems(db: ModulaWorkerDb, now: Date = new Date(), retentionDays: number = NEWS_RETENTION_DAYS): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000)
  const deleted = await db.deleteFrom('greenfield_news_items').where('published_at', '<', cutoff).executeTakeFirst()
  return Number(deleted.numDeletedRows ?? 0n)
}

async function ingestOneSource(
  db: ModulaWorkerDb,
  sourceId: string,
  fetchXml: (url: string) => Promise<string>,
  now: Date,
): Promise<NewsSourceResult> {
  const result: NewsSourceResult = {sourceId, fetched: 0, inserted: 0, updated: 0, errors: []}
  let items: ParsedNewsItem[]
  try {
    items = parseRssXml(await fetchXml(sourceId), sourceId, now)
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error))
    return result
  }
  result.fetched = items.length
  const existing = new Set(
    (await db.selectFrom('greenfield_news_items').select('guid').where('source_id', '=', sourceId).execute()).map(row => row.guid),
  )
  for (const item of items) {
    const isUpdate = existing.has(item.guid)
    try {
      await db
        .insertInto('greenfield_news_items')
        .values({
          news_item_id: `news-${randomUUID()}`,
          source_id: item.sourceId,
          guid: item.guid,
          title: item.title,
          description: item.description,
          url: item.url,
          image_url: item.imageUrl,
          published_at: item.publishedAt,
          fetched_at: item.fetchedAt,
          created_at: now,
          updated_at: now,
        })
        .onConflict(oc =>
          oc.columns(['source_id', 'guid']).doUpdateSet({
            title: item.title,
            description: item.description,
            url: item.url,
            image_url: item.imageUrl,
            published_at: item.publishedAt,
            fetched_at: item.fetchedAt,
            updated_at: now,
          }),
        )
        .execute()
      if (isUpdate) result.updated += 1
      else {
        result.inserted += 1
        existing.add(item.guid)
      }
    } catch (error) {
      result.errors.push(`upsert ${item.guid}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return result
}

/**
 * One ingest pass over the configured allowlist. A failing source is
 * recorded and skipped — it must never block the other sources or the
 * prune. With an empty allowlist nothing is fetched or pruned (ingestion
 * disabled); the pass is a no-op, not an error.
 */
export async function ingestAllNewsSources(
  db: ModulaWorkerDb,
  options: {
    sources: string[]
    now?: Date
    fetchXml?: (url: string) => Promise<string>
    retentionDays?: number
  },
): Promise<NewsIngestSummary> {
  const now = options.now ?? new Date()
  if (options.sources.length === 0) return {sources: [], pruned: 0, disabled: true}
  const fetchXml = options.fetchXml ?? fetchRssXml
  const sources: NewsSourceResult[] = []
  for (const sourceId of options.sources) {
    sources.push(await ingestOneSource(db, sourceId, fetchXml, now))
  }
  const pruned = await pruneNewsItems(db, now, options.retentionDays ?? NEWS_RETENTION_DAYS)
  return {sources, pruned, disabled: false}
}

/** The periodic pass main.ts schedules: configured sources, wall-clock now. */
export async function runNewsIngestPass(
  db: ModulaWorkerDb,
  config: {newsSources: string[]},
): Promise<NewsIngestSummary> {
  return ingestAllNewsSources(db, {sources: config.newsSources})
}
