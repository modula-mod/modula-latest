import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {FeedService, newsSourceName, type NewsFeedItemDto} from '../src/domains/feeds/service.js'
import {getBuiltInFeed} from '../src/domains/feeds/built-ins.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

const BBC_TOP = 'https://feeds.bbci.co.uk/news/rss.xml'
const BBC_UK = 'https://feeds.bbci.co.uk/news/uk/rss.xml'
const BBC_TECH = 'https://feeds.bbci.co.uk/news/technology/rss.xml'

// Week Summary news feed (PR 2): the `week-summary` built-in over
// `greenfield_news_items` (ingested by the worker, migration 132).
describeIfDb('Week Summary news feed', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let feed: FeedService
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-week-summary-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4049'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4049'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = root
    await migrateUp(databaseUrl!)
    const config = loadConfig()
    const created = await createServer(config)
    app = created.app
    db = created.db
    feed = new FeedService(db)
    await app.ready()
  }, 180_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_news_items').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  async function insertNews(row: {
    sourceId: string
    guid: string
    title: string
    description?: string
    url: string
    imageUrl?: string | null
    publishedAt: Date
  }) {
    const now = new Date()
    await db
      .insertInto('greenfield_news_items')
      .values({
        news_item_id: `news-${randomUUID()}`,
        source_id: row.sourceId,
        guid: row.guid,
        title: row.title,
        description: row.description ?? '',
        url: row.url,
        image_url: row.imageUrl ?? null,
        published_at: row.publishedAt,
        fetched_at: now,
        created_at: now,
        updated_at: now,
      })
      .execute()
  }

  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000)

  it('declares the week-summary built-in with the fixed contract', () => {
    const definition = getBuiltInFeed('week-summary')
    expect(definition).not.toBeNull()
    expect(definition?.feedId).toBe('week-summary')
    expect(definition?.kind).toBe('curated')
    expect(definition?.ranking).toBe('chrono')
    expect(definition?.filters.maxAgeHours).toBe(168)
    expect(definition?.sources).toEqual([{type: 'news'}])
    expect(feed.listBuiltInFeeds().map(entry => entry.feedId)).toContain('week-summary')
  })

  it('lists week-summary in My Feeds', async () => {
    const mine = await feed.listMyFeeds(null, null)
    const summary = mine.find(entry => entry.id === 'week-summary')
    expect(summary).toMatchObject({title: 'Week Summary', kind: 'curated', installed: true})
  })

  it('resolves newest-first DTOs with the exact contract fields', async () => {
    await insertNews({
      sourceId: BBC_TOP,
      guid: 'https://www.bbc.co.uk/news/articles/top1#1',
      title: 'Top story',
      description: 'One-line summary.',
      url: 'https://www.bbc.co.uk/news/articles/top1',
      imageUrl: 'https://ichef.bbci.co.uk/ace/standard/240/test.jpg',
      publishedAt: hoursAgo(2),
    })
    await insertNews({
      sourceId: BBC_TECH,
      guid: 'https://www.bbc.co.uk/news/articles/tech1#1',
      title: 'Tech story',
      description: 'Tech one-liner.',
      url: 'https://www.bbc.co.uk/news/articles/tech1',
      publishedAt: hoursAgo(5),
    })
    const page = await feed.resolveFeed('week-summary', {viewerActorId: null, limit: 20})
    expect(page.feedId).toBe('week-summary')
    expect(page.ranking).toBe('chrono')
    expect(page.hasMore).toBe(false)
    expect(page.items).toHaveLength(2)
    expect(page.items[0]?.kind).toBe('news')
    expect(page.items[0]?.rankScore).toBeNull()
    const first = page.items[0]?.payload as NewsFeedItemDto
    expect(first).toEqual({
      title: 'Top story',
      sourceName: 'BBC News',
      url: 'https://www.bbc.co.uk/news/articles/top1',
      imageUrl: 'https://ichef.bbci.co.uk/ace/standard/240/test.jpg',
      publishedAt: page.items[0]?.rankedAt,
      summary: 'One-line summary.',
    })
    expect(Object.keys(first).sort()).toEqual(['imageUrl', 'publishedAt', 'sourceName', 'summary', 'title', 'url'])
    expect((page.items[1]?.payload as NewsFeedItemDto).sourceName).toBe('BBC Technology')
  })

  it('maps each BBC source to its display name', () => {
    expect(newsSourceName(BBC_TOP)).toBe('BBC News')
    expect(newsSourceName(BBC_UK)).toBe('BBC News UK')
    expect(newsSourceName(BBC_TECH)).toBe('BBC Technology')
    expect(newsSourceName('https://feeds.example.com/news.xml')).toBe('feeds.example.com')
  })

  it('serves only the past 7 days', async () => {
    await insertNews({
      sourceId: BBC_TOP,
      guid: 'fresh',
      title: 'Fresh',
      url: 'https://www.bbc.co.uk/news/articles/fresh',
      publishedAt: hoursAgo(6 * 24),
    })
    await insertNews({
      sourceId: BBC_TOP,
      guid: 'stale',
      title: 'Stale',
      url: 'https://www.bbc.co.uk/news/articles/stale',
      publishedAt: hoursAgo(8 * 24),
    })
    const page = await feed.resolveFeed('week-summary', {viewerActorId: null, limit: 20})
    expect(page.items.map(item => (item.payload as NewsFeedItemDto).title)).toEqual(['Fresh'])
  })

  it('dedupes the same story carried by several sources', async () => {
    const url = 'https://www.bbc.co.uk/news/articles/shared1'
    await insertNews({
      sourceId: BBC_TOP,
      guid: `${url}#1`,
      title: 'Shared story',
      description: 'Top version.',
      url,
      publishedAt: hoursAgo(1),
    })
    await insertNews({
      sourceId: BBC_TECH,
      guid: `${url}#1`,
      title: 'Shared story',
      description: 'Tech version.',
      url,
      // Strictly older than the TOP row: the resolver keeps the newest
      // occurrence, so 'Top version.' must win (equal timestamps would
      // make the winner depend on millisecond timing).
      publishedAt: hoursAgo(2),
    })
    const page = await feed.resolveFeed('week-summary', {viewerActorId: null, limit: 20})
    expect(page.items).toHaveLength(1)
    expect((page.items[0]?.payload as NewsFeedItemDto).summary).toBe('Top version.')
  })

  it('pages with the createdAt|id cursor without overlap or loss', async () => {
    for (let i = 0; i < 5; i += 1) {
      await insertNews({
        sourceId: BBC_TOP,
        guid: `page-${i}`,
        title: `Story ${i}`,
        url: `https://www.bbc.co.uk/news/articles/page${i}`,
        publishedAt: hoursAgo(i + 1),
      })
    }
    const first = await feed.resolveFeed('week-summary', {viewerActorId: null, limit: 2})
    expect(first.items.map(item => (item.payload as NewsFeedItemDto).title)).toEqual(['Story 0', 'Story 1'])
    expect(first.hasMore).toBe(true)
    expect(first.nextCursor).not.toBeNull()
    const second = await feed.resolveFeed('week-summary', {viewerActorId: null, limit: 2, cursor: first.nextCursor})
    expect(second.items.map(item => (item.payload as NewsFeedItemDto).title)).toEqual(['Story 2', 'Story 3'])
    expect(second.hasMore).toBe(true)
    const third = await feed.resolveFeed('week-summary', {viewerActorId: null, limit: 2, cursor: second.nextCursor})
    expect(third.items.map(item => (item.payload as NewsFeedItemDto).title)).toEqual(['Story 4'])
    expect(third.hasMore).toBe(false)
    expect(third.nextCursor).toBeNull()
  })

  it('rejects a bogus cursor', async () => {
    await expect(
      feed.resolveFeed('week-summary', {viewerActorId: null, limit: 20, cursor: 'not-a-cursor'}),
    ).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
  })

  it('serves week-summary over GET /v1/feeds/:feedId/items with no auth', async () => {
    await insertNews({
      sourceId: BBC_UK,
      guid: 'route-1',
      title: 'Route story',
      description: 'Via the route.',
      url: 'https://www.bbc.co.uk/news/articles/route1',
      publishedAt: hoursAgo(3),
    })
    const response = await app.inject({method: 'GET', url: '/v1/feeds/week-summary/items?limit=20'})
    expect(response.statusCode).toBe(200)
    const data = response.json().data
    expect(data.feedId).toBe('week-summary')
    expect(data.items).toHaveLength(1)
    expect(data.items[0].kind).toBe('news')
    expect(data.items[0].payload).toMatchObject({title: 'Route story', sourceName: 'BBC News UK', summary: 'Via the route.'})
  })
})
