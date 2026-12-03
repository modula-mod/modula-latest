import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {isBlockedAddress} from '../src/bridges/atproto/ssrf-guard.js'
import {DEFAULT_NEWS_SOURCES, parseNewsSources} from '../src/news/sources.js'
import {
  fetchRssXml,
  ingestAllNewsSources,
  parseRssXml,
  pruneNewsItems,
} from '../src/news/rss-ingest.js'

const BBC_TOP = 'https://feeds.bbci.co.uk/news/rss.xml'

// BBC-shaped fixture: CDATA titles/descriptions, a media:thumbnail, a
// guid that is not the link, an entity-encoded title, a bad pubDate, and
// one item with nowhere to link to (skipped).
const FIXTURE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title><![CDATA[BBC News]]></title>
    <link>https://www.bbc.co.uk/news</link>
    <item>
      <title><![CDATA[Tech companies issue urgent call]]></title>
      <description><![CDATA[Major tech firms are calling for encryption upgrades.]]></description>
      <link>https://www.bbc.co.uk/news/articles/cm9w9xrkqk5no</link>
      <guid isPermaLink="false">https://www.bbc.co.uk/news/articles/cm9w9xrkqk5no#1</guid>
      <pubDate>Thu, 03 Dec 2026 10:52:23 GMT</pubDate>
      <media:thumbnail width="240" height="135" url="https://ichef.bbci.co.uk/ace/standard/240/cpsprodpb/88f0/test.jpg"/>
    </item>
    <item>
      <title>Plain &amp; simple title</title>
      <description><![CDATA[<p>Summary with <b>tags</b> to strip.</p>]]></description>
      <link>https://www.bbc.co.uk/news/articles/second1</link>
      <pubDate>not-a-date</pubDate>
    </item>
    <item>
      <title>No link item</title>
      <description>Nowhere to go.</description>
    </item>
  </channel>
</rss>`

describe('news RSS parsing', () => {
  it('parses a BBC-shaped feed into plain-text items', () => {
    const now = new Date('2026-12-03T14:00:00.000Z')
    const items = parseRssXml(FIXTURE_XML, BBC_TOP, now)
    expect(items).toHaveLength(2)

    const first = items[0]!
    expect(first.sourceId).toBe(BBC_TOP)
    expect(first.guid).toBe('https://www.bbc.co.uk/news/articles/cm9w9xrkqk5no#1')
    expect(first.title).toBe('Tech companies issue urgent call')
    expect(first.description).toBe('Major tech firms are calling for encryption upgrades.')
    expect(first.url).toBe('https://www.bbc.co.uk/news/articles/cm9w9xrkqk5no')
    expect(first.imageUrl).toBe('https://ichef.bbci.co.uk/ace/standard/240/cpsprodpb/88f0/test.jpg')
    expect(first.publishedAt.toISOString()).toBe('2026-12-03T10:52:23.000Z')
    expect(first.description).not.toContain('<')

    // Guid falls back to the link, entities decode, tags are stripped,
    // and an unparseable pubDate falls back to the fetch time.
    const second = items[1]!
    expect(second.guid).toBe('https://www.bbc.co.uk/news/articles/second1')
    expect(second.title).toBe('Plain & simple title')
    expect(second.description).toBe('Summary with tags to strip.')
    expect(second.imageUrl).toBeNull()
    expect(second.publishedAt).toEqual(now)
  })

  it('throws on a document with no RSS channel', () => {
    expect(() => parseRssXml('<html><body>not rss</body></html>', BBC_TOP)).toThrow(/No RSS channel/)
    expect(() => parseRssXml('not xml at all {{{', BBC_TOP)).toThrow()
  })

  it('skips items with no title or no link', () => {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
      <item><description>No title</description><link>https://example.com/a</link></item>
      <item><title>No link</title><description>No link</description></item>
    </channel></rss>`
    expect(parseRssXml(xml, BBC_TOP)).toHaveLength(0)
  })
})

describe('news source allowlist (fail closed)', () => {
  it('defaults to the three BBC feeds', () => {
    expect(parseNewsSources(undefined)).toEqual([
      'https://feeds.bbci.co.uk/news/rss.xml',
      'https://feeds.bbci.co.uk/news/uk/rss.xml',
      'https://feeds.bbci.co.uk/news/technology/rss.xml',
    ])
    expect(DEFAULT_NEWS_SOURCES).toEqual(parseNewsSources(undefined))
  })

  it('empty string disables ingestion', () => {
    expect(parseNewsSources('')).toEqual([])
    expect(parseNewsSources('  ,  ')).toEqual([])
  })

  it('refuses non-http(s) URLs, credentials, and garbage', () => {
    expect(() => parseNewsSources('ftp://example.com/feed.xml')).toThrow(/only http\/https/)
    expect(() => parseNewsSources('https://user:pass@example.com/feed.xml')).toThrow(/credentials/)
    expect(() => parseNewsSources('not a url')).toThrow(/not a URL/)
  })
})

describe('news SSRF guard', () => {
  it('blocks loopback, private, CGNAT and multicast addresses', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', '169.254.1.1', '224.0.0.1', '::1', 'fc00::1', 'fe80::1']) {
      expect(isBlockedAddress(ip)).toBe(true)
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '151.101.0.1']) {
      expect(isBlockedAddress(ip)).toBe(false)
    }
  })

  it('refuses to fetch a loopback URL', async () => {
    await expect(fetchRssXml('http://127.0.0.1:9/rss.xml')).rejects.toThrow(/Blocked address/)
    await expect(fetchRssXml('http://localhost:9/rss.xml')).rejects.toThrow(/Blocked address/)
  })
})

// Live-database tests only run when a migrated test database is
// configured (same pattern as lease.test.ts); they are skipped, not
// failed, otherwise so `pnpm test` stays hermetic without a database.
const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe : describe.skip

describeLive('news RSS ingest (live database)', () => {
  let db: ModulaWorkerDb
  const sourceSuffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const sourceA = `test-news-a-${sourceSuffix}`
  const sourceB = `test-news-b-${sourceSuffix}`

  beforeAll(async () => {
    db = createDb(testDatabaseUrl as string)
  })

  afterAll(async () => {
    await db.deleteFrom('greenfield_news_items').where('source_id', 'like', `test-news-%-${sourceSuffix}`).execute()
    await db.destroy()
  })

  it('upserts by (source_id, guid): a re-fetch never duplicates', async () => {
    const fetchXml = async () => FIXTURE_XML
    const first = await ingestAllNewsSources(db, {sources: [sourceA], fetchXml})
    expect(first.disabled).toBe(false)
    expect(first.sources[0]).toMatchObject({sourceId: sourceA, fetched: 2, inserted: 2, updated: 0, errors: []})
    const second = await ingestAllNewsSources(db, {sources: [sourceA], fetchXml})
    expect(second.sources[0]).toMatchObject({fetched: 2, inserted: 0, updated: 2, errors: []})
    const rows = await db
      .selectFrom('greenfield_news_items')
      .selectAll()
      .where('source_id', '=', sourceA)
      .execute()
    expect(rows).toHaveLength(2)
    expect(rows.map(row => row.guid).sort()).toEqual([
      'https://www.bbc.co.uk/news/articles/cm9w9xrkqk5no#1',
      'https://www.bbc.co.uk/news/articles/second1',
    ])
  })

  it('updates title/description/image on re-ingest', async () => {
    const changed = FIXTURE_XML.replace(
      'Major tech firms are calling for encryption upgrades.',
      'Updated one-line summary.',
    )
    await ingestAllNewsSources(db, {sources: [sourceA], fetchXml: async () => changed})
    const row = await db
      .selectFrom('greenfield_news_items')
      .selectAll()
      .where('source_id', '=', sourceA)
      .where('guid', '=', 'https://www.bbc.co.uk/news/articles/cm9w9xrkqk5no#1')
      .executeTakeFirstOrThrow()
    expect(row.description).toBe('Updated one-line summary.')
    expect(row.title).toBe('Tech companies issue urgent call')
    expect(row.image_url).toBe('https://ichef.bbci.co.uk/ace/standard/240/cpsprodpb/88f0/test.jpg')
  })

  it('prunes items older than 14 days', async () => {
    const now = new Date()
    const staleAt = new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000)
    await db
      .insertInto('greenfield_news_items')
      .values({
        news_item_id: `news-${randomUUID()}`,
        source_id: sourceA,
        guid: `test-stale-${sourceSuffix}`,
        title: 'Stale',
        description: '',
        url: 'https://example.com/stale',
        image_url: null,
        published_at: staleAt,
        fetched_at: staleAt,
        created_at: staleAt,
        updated_at: staleAt,
      })
      .execute()
    const pruned = await pruneNewsItems(db, now, 14)
    expect(pruned).toBeGreaterThanOrEqual(1)
    const gone = await db
      .selectFrom('greenfield_news_items')
      .selectAll()
      .where('guid', '=', `test-stale-${sourceSuffix}`)
      .executeTakeFirst()
    expect(gone).toBeUndefined()
  })

  it('fetches only configured sources, and an empty allowlist fetches nothing', async () => {
    const requested: string[] = []
    const fetchXml = async (url: string) => {
      requested.push(url)
      return FIXTURE_XML
    }
    await ingestAllNewsSources(db, {sources: [sourceA, sourceB], fetchXml})
    expect(requested.sort()).toEqual([sourceA, sourceB].sort())
    requested.length = 0
    const disabled = await ingestAllNewsSources(db, {sources: [], fetchXml})
    expect(disabled).toEqual({sources: [], pruned: 0, disabled: true})
    expect(requested).toEqual([])
  })

  it('a failing source is recorded and never blocks the others', async () => {
    const fetchXml = async (url: string) => {
      if (url === sourceB) throw new Error('boom')
      return FIXTURE_XML
    }
    const summary = await ingestAllNewsSources(db, {sources: [sourceA, sourceB], fetchXml})
    expect(summary.sources[0]).toMatchObject({sourceId: sourceA, fetched: 2, errors: []})
    expect(summary.sources[1]?.sourceId).toBe(sourceB)
    expect(summary.sources[1]?.errors).toEqual(['boom'])
    const rows = await db
      .selectFrom('greenfield_news_items')
      .selectAll()
      .where('source_id', '=', sourceA)
      .execute()
    expect(rows.length).toBeGreaterThan(0)
  })
})
