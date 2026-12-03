/**
 * Week Summary news feed — RSS source allowlist (fail closed).
 *
 * `MODULA_NEWS_SOURCES` is the ONLY list of feeds the worker will ever
 * fetch: the ingest pass fetches exactly these URLs and nothing else, so
 * an unconfigured source can never be pulled in by a bad row, a bad
 * request, or a bad deploy. Unset → the three BBC feeds below (the only
 * sources Andrei approved, 2026-12-03). Set to empty → ingestion disabled
 * entirely (no fetch, no prune). Any other value must be a comma-separated
 * list of http(s) URLs — anything else refuses to start.
 */
export const DEFAULT_NEWS_SOURCES: readonly string[] = [
  'https://feeds.bbci.co.uk/news/rss.xml',
  'https://feeds.bbci.co.uk/news/uk/rss.xml',
  'https://feeds.bbci.co.uk/news/technology/rss.xml',
]

/** Parse `MODULA_NEWS_SOURCES`. Throws on any entry that is not an http(s) URL — fail closed, never silently skip. */
export function parseNewsSources(raw: string | undefined): string[] {
  if (raw === undefined) return [...DEFAULT_NEWS_SOURCES]
  const entries = raw
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
  const sources: string[] = []
  for (const entry of entries) {
    let url: URL
    try {
      url = new URL(entry)
    } catch {
      throw new Error(`Invalid MODULA_NEWS_SOURCES entry (not a URL): ${entry}`)
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`Invalid MODULA_NEWS_SOURCES entry (only http/https allowed): ${entry}`)
    }
    if (url.username || url.password) {
      throw new Error(`Invalid MODULA_NEWS_SOURCES entry (credentials in URL): ${entry}`)
    }
    sources.push(url.toString())
  }
  return sources
}
