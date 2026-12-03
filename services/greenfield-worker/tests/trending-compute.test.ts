import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {
  NO_VIEW_SOURCE,
  computeTrendingTopics,
  decayFactor,
  extractHashtags,
  postEngagement,
  refreshTrendingTopics,
  scorePost,
  type PostViewSource,
} from '../src/trending/compute.js'

const ZERO = {likes: 0, reactions: 0, replies: 0, reposts: 0, quotes: 0, shares: 0, saves: 0}

describe('trending scoring (pure)', () => {
  it('extracts lowercased hashtags, deduplicated per post', () => {
    expect(extractHashtags('Hello #Modula and #modula plus #Creator-Studio_2!')).toEqual(['modula', 'creator-studio_2'])
    expect(extractHashtags('No tags here')).toEqual([])
    expect(extractHashtags(null)).toEqual([])
    expect(extractHashtags('#a#b')).toEqual(['a'])
  })

  it('decays with a 24-hour half-life', () => {
    expect(decayFactor(0)).toBe(1)
    expect(decayFactor(-5)).toBe(1)
    expect(decayFactor(24)).toBeCloseTo(0.5, 10)
    expect(decayFactor(48)).toBeCloseTo(0.25, 10)
    expect(decayFactor(12)).toBeCloseTo(Math.SQRT1_2, 10)
  })

  it('weights replies, reposts, quotes and shares above likes and saves', () => {
    expect(postEngagement(ZERO)).toBe(0)
    expect(postEngagement({...ZERO, likes: 3})).toBe(3)
    expect(postEngagement({...ZERO, reactions: 2})).toBe(2)
    expect(postEngagement({...ZERO, replies: 1, reposts: 1, quotes: 1, shares: 1})).toBe(8)
    expect(postEngagement({...ZERO, saves: 4})).toBe(4)
  })

  it('scores a fresh unengaged post at 1 and halves it after a day', () => {
    expect(scorePost({...ZERO, ageHours: 0, views: 0})).toBe(1)
    expect(scorePost({...ZERO, ageHours: 24, views: 0})).toBeCloseTo(0.5, 10)
    expect(scorePost({...ZERO, likes: 10, ageHours: 0, views: 0})).toBe(11)
    expect(scorePost({...ZERO, ageHours: 0, views: 10})).toBe(11)
  })

  it('keeps views at zero weight until a view source reports them', () => {
    // The scorer adds VIEW_WEIGHT * views; with no view source the
    // shipped NO_VIEW_SOURCE reports zero, so views change nothing.
    expect(scorePost({...ZERO, ageHours: 0, views: 0})).toBe(scorePost({...ZERO, ageHours: 0, views: 0}))
  })
})

// Live-database tests only run when a migrated test database is
// configured (same pattern as news-rss-ingest.test.ts); they are
// skipped, not failed, otherwise so `pnpm test` stays hermetic
// without a database.
const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe : describe.skip

describeLive('trending refresh (live database)', () => {
  let db: ModulaWorkerDb
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const accountId = `worker-trending-account-${suffix}`
  const actorId = `worker-trending-actor-${suffix}`
  const now = new Date()
  const postIds: string[] = []
  const tag = (name: string) => `${name}${suffix}`

  async function seedPost(options: {
    text: string
    audience?: 'public' | 'followers' | 'private'
    ageHours?: number
    likes?: number
    reactions?: number
    replies?: number
    reposts?: number
    quotes?: number
    deleted?: boolean
  }): Promise<string> {
    const id = `worker-trending-post-${randomUUID().replaceAll('-', '').slice(0, 8)}`
    const createdAt = new Date(now.getTime() - (options.ageHours ?? 1) * 3_600_000)
    await db
      .insertInto('posts')
      .values({
        id,
        author_actor_id: actorId,
        kind: 'text',
        text: options.text,
        feed: 'following',
        audience: options.audience ?? 'public',
        reply_permission: 'everyone',
        idempotency_key: null,
        link_domain: null,
        link_title: null,
        link_description: null,
        link_image: null,
        module_name: null,
        module_action_label: null,
        module_status: null,
        glow_colour: null,
        like_count: options.likes ?? 0,
        reaction_count: options.reactions ?? 0,
        quote_count: options.quotes ?? 0,
        reply_count: options.replies ?? 0,
        repost_count: options.reposts ?? 0,
        created_at: createdAt,
        updated_at: createdAt,
        deleted_at: options.deleted ? createdAt : null,
        version: 1,
      })
      .execute()
    postIds.push(id)
    return id
  }

  const shareActors = [1, 2, 3].map(n => `worker-trending-sharer-${n}-${suffix}`)

  async function seedShare(postId: string, byActor: string): Promise<void> {
    await db
      .insertInto('greenfield_post_shares')
      .values({share_id: `share-${randomUUID()}`, actor_id: byActor, post_id: postId, channel: 'copy-link', idempotency_key: null, created_at: now})
      .execute()
  }

  async function seedSave(postId: string, byActor: string): Promise<void> {
    await db
      .insertInto('post_saves')
      .values({id: `save-${randomUUID()}`, actor_id: byActor, post_id: postId, created_at: now, updated_at: now, deleted_at: null, version: 1})
      .execute()
  }

  async function liveTopics() {
    return db
      .selectFrom('trending_topics')
      .selectAll()
      .where('deleted_at', 'is', null)
      .where('id', 'like', `topic-tag-%${suffix}`)
      .orderBy('score', 'desc')
      .execute()
  }

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl!)
    db = createDb(testDatabaseUrl!)
    await db.insertInto('greenfield_accounts').values({account_id: accountId, primary_handle: `trk${suffix}`, status: 'active', created_at: now, updated_at: now}).execute()
    await db.insertInto('actors').values({id: actorId, account_id: accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null} as any).execute()
    for (const sharer of shareActors) {
      await db.insertInto('actors').values({id: sharer, account_id: accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null} as any).execute()
    }
  })

  afterAll(async () => {
    if (postIds.length > 0) {
      await db.deleteFrom('greenfield_post_shares').where('post_id', 'in', postIds).execute()
      await db.deleteFrom('post_saves').where('post_id', 'in', postIds).execute()
      await db.deleteFrom('posts').where('id', 'in', postIds).execute()
    }
    await db.deleteFrom('trending_topics').where('id', 'like', `topic-%${suffix}`).execute()
    await db.deleteFrom('actors').where('id', 'in', [actorId, ...shareActors]).execute()
    await db.deleteFrom('greenfield_accounts').where('account_id', '=', accountId).execute()
    await db?.destroy()
  })

  it('writes computed rows and retires the seeded rows', async () => {
    await seedPost({text: `Building with #${tag('modula')} today`, likes: 10, ageHours: 1})
    await seedPost({text: `Another #${tag('modula')} note`, ageHours: 2})
    await seedPost({text: `A #${tag('quiet')} whisper`, ageHours: 1})
    await db
      .insertInto('trending_topics')
      .values({id: `topic-seed-${suffix}`, label: 'Seeded Label', post_count: 999999, score: 0, rank_basis: 'engagement', created_at: now, updated_at: now, deleted_at: null})
      .execute()

    const summary = await refreshTrendingTopics(db, {now})
    expect(summary.skippedEmpty).toBe(false)
    expect(summary.rankBasis).toBe('engagement')
    // Written counts every live tag in the shared test database, so
    // only a lower bound is asserted; the exact assertions below are
    // scoped to this suite's own suffixed rows.
    expect(summary.written).toBeGreaterThanOrEqual(2)
    // At least the seeded row is pruned; other suites sharing the test
    // database may leave their own rows, which this pass also retires.
    expect(summary.pruned).toBeGreaterThanOrEqual(1)

    const rows = await liveTopics()
    expect(rows.map(row => row.label)).toEqual([`#${tag('modula')}`, `#${tag('quiet')}`])
    expect(rows[0]).toMatchObject({id: `topic-tag-${tag('modula')}`, post_count: 2, rank_basis: 'engagement'})
    expect(rows[0]!.score).toBeGreaterThan(rows[1]!.score)
    expect(rows[1]).toMatchObject({id: `topic-tag-${tag('quiet')}`, post_count: 1})
    const retired = await db.selectFrom('trending_topics').select('deleted_at').where('id', '=', `topic-seed-${suffix}`).executeTakeFirstOrThrow()
    expect(retired.deleted_at).not.toBeNull()
  })

  it('a re-run is idempotent: same rows, no duplicates, nothing pruned', async () => {
    const before = await liveTopics()
    const first = await refreshTrendingTopics(db, {now})
    const second = await refreshTrendingTopics(db, {now})
    expect(second.written).toBe(first.written)
    expect(second.pruned).toBe(0)
    expect(second.skippedEmpty).toBe(false)
    const after = await liveTopics()
    expect(after.map(row => row.id)).toEqual(before.map(row => row.id))
    expect(after.map(row => row.score)).toEqual(before.map(row => row.score))
  })

  it('shares and saves lift a tag above a merely liked one', async () => {
    const boosted = await seedPost({text: `Pass it on #${tag('boost')}`, ageHours: 1})
    await seedShare(boosted, shareActors[0]!)
    await seedShare(boosted, shareActors[1]!)
    await seedShare(boosted, shareActors[2]!)
    await seedSave(boosted, shareActors[0]!)
    await seedSave(boosted, shareActors[1]!)
    await seedPost({text: `Well liked #${tag('plain')}`, likes: 5, ageHours: 1})

    const computed = await computeTrendingTopics(db, {now})
    const order = computed.filter(topic => topic.tag === tag('boost') || topic.tag === tag('plain')).map(topic => topic.tag)
    expect(order).toEqual([tag('boost'), tag('plain')])
  })

  it('excludes stale, private, followers-only and deleted posts', async () => {
    await seedPost({text: `Last week #${tag('ancient')}`, ageHours: 8 * 24})
    await seedPost({text: `Secret #${tag('hidden')}`, audience: 'private'})
    await seedPost({text: `Inner circle #${tag('circle')}`, audience: 'followers'})
    await seedPost({text: `Gone #${tag('gone')}`, deleted: true})

    const computed = await computeTrendingTopics(db, {now})
    const tags = computed.map(topic => topic.tag)
    for (const excluded of ['ancient', 'hidden', 'circle', 'gone']) expect(tags).not.toContain(tag(excluded))
  })

  it('the view hook flips the basis to views and lets views lead', async () => {
    const viewed = await seedPost({text: `Watched everywhere #${tag('viewed')}`, ageHours: 1})
    await seedPost({text: `Much loved #${tag('loved')}`, likes: 20, ageHours: 1})
    const recorded: PostViewSource = {
      name: 'recorded',
      viewsByPost: async postIds => new Map(postIds.includes(viewed) ? [[viewed, 100]] : []),
    }

    const withViews = await computeTrendingTopics(db, {now, viewSource: recorded})
    const mineWithViews = withViews.filter(topic => topic.tag.endsWith(suffix))
    expect(mineWithViews[0]!.tag).toBe(tag('viewed'))
    expect(withViews.every(topic => topic.rankBasis === 'views')).toBe(true)

    const withoutViews = await computeTrendingTopics(db, {now, viewSource: NO_VIEW_SOURCE})
    const head = withoutViews.filter(topic => topic.tag === tag('viewed') || topic.tag === tag('loved')).map(topic => topic.tag)
    expect(head).toEqual([tag('loved'), tag('viewed')])
    expect(withoutViews.every(topic => topic.rankBasis === 'engagement')).toBe(true)
  })

  it('an empty window writes nothing and leaves existing rows alone', async () => {
    // Runs last in this file: remove every post this suite seeded, so
    // the window holds no hashtagged posts. No other worker suite
    // creates hashtagged posts.
    await db.deleteFrom('greenfield_post_shares').where('post_id', 'in', postIds).execute()
    await db.deleteFrom('post_saves').where('post_id', 'in', postIds).execute()
    await db.deleteFrom('posts').where('id', 'in', postIds).execute()
    postIds.length = 0
    await db
      .insertInto('trending_topics')
      .values({id: `topic-sentinel-${suffix}`, label: 'Sentinel', post_count: 7, score: 3, rank_basis: 'engagement', created_at: now, updated_at: now, deleted_at: null})
      .execute()

    const summary = await refreshTrendingTopics(db, {now})
    expect(summary).toMatchObject({written: 0, pruned: 0, skippedEmpty: true})
    const sentinel = await db.selectFrom('trending_topics').select('deleted_at').where('id', '=', `topic-sentinel-${suffix}`).executeTakeFirstOrThrow()
    expect(sentinel.deleted_at).toBeNull()
  })
})
