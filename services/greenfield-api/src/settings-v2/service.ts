import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../database/client.js'
import {verifyPassword} from '../lib/password.js'
import {CredentialRegistryService} from '../auth/credentials/service.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {minor} from '../domains/finance/money.js'
import {resolveAppPreferences, validateAppPreferencePatch, type AppPreferences} from './preferences.js'
import {QUIET_WORDS_PREFERENCE_KEY} from '../domains/feeds/quiet-words.js'
import {CONVERSATION_MUTES_PREFERENCE_KEY} from '../domains/notifications/conversation-mute.js'

export const INSIGHT_WINDOWS = [7, 28, 90] as const
export type InsightWindow = (typeof INSIGHT_WINDOWS)[number]

// Creator view tracking: at most 100 impression events per request and 600
// per account per rolling 5 minutes. Impressions are high-volume by nature
// (one feed scroll can emit dozens); the batch cap keeps a single request
// small and the rolling cap keeps one client from flooding the tables.
// Both limits are enforced before any row is written.
export const IMPRESSION_BATCH_LIMIT = 100
const IMPRESSION_RATE_LIMIT = 600
const IMPRESSION_RATE_WINDOW_MS = 5 * 60_000

type RelationRow = {relation_id: string; profile_id: string; actor_id: string; handle: string; display_name: string; avatar_url: string | null; since: string}
export type RelationListKind = 'mutes' | 'blocks'
export const RELATION_LIST_MAX_LIMIT = 500

const STEP_UP_ATTEMPTS = 5
const STEP_UP_WINDOW_MS = 15 * 60_000

export class SettingsV2Service {
  private readonly attempts = new Map<string, number[]>()
  private readonly impressionEvents = new Map<string, number[]>()
  private readonly credentials: CredentialRegistryService

  constructor(
    private readonly db: ModulaDb,
    private readonly sessions?: GreenfieldSessionService,
    // P2: real payout status (provider + threshold). Optional so existing callers keep working.
    private readonly monetisation?: {provider: string | null; payoutsEnabled: boolean; payoutThresholdMinor: number | null},
  ) {
    this.credentials = new CredentialRegistryService(db as any)
  }

  // MARK: App preferences + digests

  async preferences(accountId: string) {
    const row = await this.db.selectFrom('greenfield_account_app_preferences').select(['preferences', 'version', 'updated_at']).where('account_id', '=', accountId).executeTakeFirst()
    return {
      preferences: resolveAppPreferences(row?.preferences),
      version: row?.version ?? 0,
      updatedAt: row?.updated_at?.toISOString() ?? null,
      digests: await this.digestStatus(accountId, resolveAppPreferences(row?.preferences)),
    }
  }

  async updatePreferences(accountId: string, body: unknown) {
    const patch = validateAppPreferencePatch(body)
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      const current = await trx.selectFrom('greenfield_account_app_preferences').select(['preferences']).where('account_id', '=', accountId).forUpdate().executeTakeFirst()
      const merged: Record<string, unknown> = {...resolveAppPreferences(current?.preferences), ...patch}
      // Find 149 rules share this JSONB under a reserved key the app
      // preference rules do not know; a preference patch must never wipe
      // a member's quiet words.
      const stored = current?.preferences
      if (stored && typeof stored === 'object' && !Array.isArray(stored) && QUIET_WORDS_PREFERENCE_KEY in stored) {
        merged[QUIET_WORDS_PREFERENCE_KEY] = (stored as Record<string, unknown>)[QUIET_WORDS_PREFERENCE_KEY]
      }
      // Find 416 mutes share this JSONB under a reserved key the app
      // preference rules do not know; a preference patch must never wipe
      // a member's muted conversations.
      if (stored && typeof stored === 'object' && !Array.isArray(stored) && CONVERSATION_MUTES_PREFERENCE_KEY in stored) {
        merged[CONVERSATION_MUTES_PREFERENCE_KEY] = (stored as Record<string, unknown>)[CONVERSATION_MUTES_PREFERENCE_KEY]
      }
      if (current) {
        await trx.updateTable('greenfield_account_app_preferences')
          .set({preferences: JSON.stringify(merged) as any, version: sql`version + 1` as any, updated_at: now})
          .where('account_id', '=', accountId).execute()
      } else {
        await trx.insertInto('greenfield_account_app_preferences')
          .values({account_id: accountId, preferences: JSON.stringify(merged) as any, version: 1, updated_at: now}).execute()
      }
    })
    return this.preferences(accountId)
  }

  private async digestStatus(accountId: string, preferences: AppPreferences) {
    const email = await this.db.selectFrom('greenfield_auth_identities').select(['identifier', 'verified_at'])
      .where('account_id', '=', accountId).where('kind', '=', 'email').orderBy('created_at', 'asc').executeTakeFirst()
    const recent = await this.db.selectFrom('greenfield_digest_deliveries').select(['digest_kind', 'period_key', 'outcome', 'created_at'])
      .where('account_id', '=', accountId).orderBy('created_at', 'desc').limit(6).execute()
    return {
      deliveryEmail: email ? maskEmail(email.identifier) : null,
      emailVerified: Boolean(email?.verified_at),
      weeklyEnabled: preferences['digests.weekly'] === true,
      morningEnabled: preferences['digests.morning'] === true,
      announcementsEnabled: preferences['announcements'] === true,
      timeZone: preferences['digests.timeZone'],
      schedule: {morning: 'Daily, between 07:00 and 11:00 in your time zone', weekly: 'Mondays, between 08:00 and 14:00 in your time zone'},
      recent: recent.map(row => ({kind: row.digest_kind, period: row.period_key, outcome: row.outcome, at: row.created_at.toISOString()})),
    }
  }

  // MARK: Mutes and blocks
  //
  // These lists used to stop silently at 500 rows, so an account with more
  // mutes or blocks than that could neither see nor undo the rest, and a
  // client had no way to find one person in a long list. They now accept
  // ?limit (1-500), ?cursor and ?q (handle or display name), and answer
  // {items, nextCursor, hasMore, total}. No query still returns the first
  // 500 exactly as before, so existing clients keep working unchanged;
  // the extra fields are additive. Ordering is (created_at, relation id)
  // descending — the id breaks timestamp ties, and the cursor carries the
  // timestamp at database (microsecond) precision, so pages can neither
  // skip nor repeat a row that shares a millisecond with its neighbour.

  async mutes(accountId: string, query?: unknown) {
    return this.relationPage('mutes', accountId, query)
  }

  async blocks(accountId: string, query?: unknown) {
    return this.relationPage('blocks', accountId, query)
  }

  private async relationPage(kind: RelationListKind, accountId: string, queryInput: unknown) {
    const {limit, cursor, search} = parseRelationListQuery(kind, queryInput)
    // The table and its columns come from this fixed pair, never from the
    // caller; account, search and cursor values stay bound parameters.
    const source = kind === 'mutes'
      ? sql`FROM mutes r
          JOIN actors me ON me.id = r.muter_actor_id AND me.account_id = ${accountId}
          JOIN profiles p ON p.actor_id = r.muted_actor_id AND p.deleted_at IS NULL`
      : sql`FROM blocks r
          JOIN actors me ON me.id = r.blocker_actor_id AND me.account_id = ${accountId}
          JOIN profiles p ON p.actor_id = r.blocked_actor_id AND p.deleted_at IS NULL`
    const matching = search
      ? sql`AND (p.handle ILIKE ${likePattern(search)} ESCAPE '\\' OR p.display_name ILIKE ${likePattern(search)} ESCAPE '\\')`
      : sql``
    const counted = await sql<{total: number}>`
      SELECT count(*)::int AS total ${source}
      WHERE r.deleted_at IS NULL ${matching}`.execute(this.db)
    const rows = await sql<RelationRow>`
      SELECT r.id AS relation_id, p.id AS profile_id, p.actor_id, p.handle, p.display_name, p.avatar_url,
        to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS since
      ${source}
      WHERE r.deleted_at IS NULL ${matching}
        ${cursor ? sql`AND (r.created_at, r.id) < (${cursor.since}::timestamptz, ${cursor.id})` : sql``}
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT ${limit + 1}`.execute(this.db)
    const hasMore = rows.rows.length > limit
    const page = hasMore ? rows.rows.slice(0, limit) : rows.rows
    const last = page[page.length - 1]
    return {
      items: this.mapRelations(page),
      nextCursor: hasMore && last ? encodeRelationCursor(kind, last) : null,
      hasMore,
      // Everyone matching the search, not just what is left after the cursor.
      total: Number(counted.rows[0]?.total ?? 0),
    }
  }

  private mapRelations(rows: RelationRow[]) {
    return rows.map(row => ({
      profileId: row.profile_id,
      actorId: row.actor_id,
      handle: row.handle,
      displayName: row.display_name,
      avatarUrl: row.avatar_url,
      since: new Date(row.since).toISOString(),
    }))
  }

  // MARK: Creator insights

  async insights(accountId: string, daysInput: unknown) {
    const days = Number(daysInput ?? 28) as InsightWindow
    if (!INSIGHT_WINDOWS.includes(days)) invalid('days must be 7, 28 or 90', 'days')
    const series = await sql<{day: string; likes: string; reactions: string; comments: string; shares: string; saves: string; followers: string; posts: string; story_views: string; post_views: string; profile_views: string; reach: string}>`
      WITH me AS (SELECT id FROM actors WHERE account_id = ${accountId}),
      my_posts AS (SELECT id FROM posts WHERE author_actor_id IN (SELECT id FROM me) AND deleted_at IS NULL),
      days AS (SELECT generate_series((now() AT TIME ZONE 'UTC')::date - (${days}::int - 1), (now() AT TIME ZONE 'UTC')::date, interval '1 day')::date AS day)
      SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
        (SELECT count(*) FROM post_likes l WHERE l.post_id IN (SELECT id FROM my_posts) AND l.deleted_at IS NULL AND l.actor_id NOT IN (SELECT id FROM me) AND (l.created_at AT TIME ZONE 'UTC')::date = d.day) AS likes,
        (SELECT count(*) FROM greenfield_reactions r WHERE r.post_id IN (SELECT id FROM my_posts) AND r.actor_id NOT IN (SELECT id FROM me) AND (r.created_at AT TIME ZONE 'UTC')::date = d.day) AS reactions,
        (SELECT count(*) FROM greenfield_comments c WHERE c.post_id IN (SELECT id FROM my_posts) AND c.deleted_at IS NULL AND c.author_actor_id NOT IN (SELECT id FROM me) AND (c.created_at AT TIME ZONE 'UTC')::date = d.day) AS comments,
        (SELECT count(*) FROM greenfield_post_shares s WHERE s.post_id IN (SELECT id FROM my_posts) AND s.actor_id NOT IN (SELECT id FROM me) AND (s.created_at AT TIME ZONE 'UTC')::date = d.day) AS shares,
        (SELECT count(*) FROM post_saves v WHERE v.post_id IN (SELECT id FROM my_posts) AND v.deleted_at IS NULL AND v.actor_id NOT IN (SELECT id FROM me) AND (v.created_at AT TIME ZONE 'UTC')::date = d.day) AS saves,
        (SELECT count(*) FROM follows f WHERE f.followed_actor_id IN (SELECT id FROM me) AND f.deleted_at IS NULL AND (f.created_at AT TIME ZONE 'UTC')::date = d.day) AS followers,
        (SELECT count(*) FROM posts p WHERE p.author_actor_id IN (SELECT id FROM me) AND p.deleted_at IS NULL AND (p.created_at AT TIME ZONE 'UTC')::date = d.day) AS posts,
        (SELECT count(*) FROM greenfield_story_views sv JOIN greenfield_story_items si ON si.item_id = sv.item_id JOIN greenfield_story_groups sg ON sg.group_id = si.group_id
           WHERE sg.owner_actor_id IN (SELECT id FROM me) AND sv.viewer_actor_id NOT IN (SELECT id FROM me) AND (sv.viewed_at AT TIME ZONE 'UTC')::date = d.day) AS story_views,
        (SELECT count(*) FROM greenfield_creator_post_views pv JOIN posts p ON p.id = pv.post_id
           WHERE p.author_actor_id IN (SELECT id FROM me) AND pv.viewed_date = d.day) AS post_views,
        (SELECT count(*) FROM greenfield_creator_profile_views pv JOIN profiles pr ON pr.id = pv.profile_id
           WHERE pr.actor_id IN (SELECT id FROM me) AND pv.viewed_date = d.day) AS profile_views,
        (SELECT count(*) FROM (
           SELECT pv.viewer_actor_id FROM greenfield_creator_post_views pv JOIN posts p ON p.id = pv.post_id
             WHERE p.author_actor_id IN (SELECT id FROM me) AND pv.viewed_date = d.day
           UNION
           SELECT pv.viewer_actor_id FROM greenfield_creator_profile_views pv JOIN profiles pr ON pr.id = pv.profile_id
             WHERE pr.actor_id IN (SELECT id FROM me) AND pv.viewed_date = d.day) reach_viewers) AS reach
      FROM days d ORDER BY d.day`.execute(this.db)

    const top = await sql<{id: string; text: string | null; kind: string; created_at: Date; like_count: number; reaction_count: number; reply_count: number; repost_count: number; shares: string; saves: string; views: string}>`
      SELECT p.id, p.text, p.kind, p.created_at, p.like_count, p.reaction_count, p.reply_count, p.repost_count,
        (SELECT count(*) FROM greenfield_post_shares s WHERE s.post_id = p.id) AS shares,
        (SELECT count(*) FROM post_saves v WHERE v.post_id = p.id AND v.deleted_at IS NULL) AS saves,
        (SELECT count(*) FROM greenfield_creator_post_views pv WHERE pv.post_id = p.id AND pv.viewed_date >= (now() AT TIME ZONE 'UTC')::date - (${days}::int - 1)) AS views
      FROM posts p
      WHERE p.author_actor_id IN (SELECT id FROM actors WHERE account_id = ${accountId}) AND p.deleted_at IS NULL
        AND p.created_at >= now() - make_interval(days => ${days}::int)
      ORDER BY (p.like_count + p.reaction_count + p.reply_count * 2 + p.repost_count * 2) DESC, p.created_at DESC
      LIMIT 5`.execute(this.db)

    const followerTotal = await sql<{count: string}>`
      SELECT count(*) FROM follows WHERE followed_actor_id IN (SELECT id FROM actors WHERE account_id = ${accountId}) AND deleted_at IS NULL`.execute(this.db)

    // Views were never recorded before this feature shipped, so the earliest
    // recorded day is the honest start of the view series. Days before it
    // are zero because nothing was tracked, not because nobody looked.
    const trackingSince = await sql<{day: string | null}>`
      SELECT to_char(min(day), 'YYYY-MM-DD') AS day FROM (
        SELECT min(pv.viewed_date) AS day FROM greenfield_creator_post_views pv JOIN posts p ON p.id = pv.post_id
          WHERE p.author_actor_id IN (SELECT id FROM actors WHERE account_id = ${accountId})
        UNION ALL
        SELECT min(pv.viewed_date) AS day FROM greenfield_creator_profile_views pv JOIN profiles pr ON pr.id = pv.profile_id
          WHERE pr.actor_id IN (SELECT id FROM actors WHERE account_id = ${accountId})) tracked`.execute(this.db)

    const points = series.rows.map(row => ({
      date: row.day,
      likes: Number(row.likes),
      reactions: Number(row.reactions),
      comments: Number(row.comments),
      shares: Number(row.shares),
      saves: Number(row.saves),
      newFollowers: Number(row.followers),
      posts: Number(row.posts),
      storyViews: Number(row.story_views),
      postViews: Number(row.post_views),
      profileViews: Number(row.profile_views),
      reach: Number(row.reach),
    }))
    const sum = (key: keyof (typeof points)[number]) => points.reduce((total, point) => total + Number(point[key]), 0)
    return {
      days,
      generatedAt: new Date().toISOString(),
      totals: {
        likes: sum('likes'),
        reactions: sum('reactions'),
        comments: sum('comments'),
        shares: sum('shares'),
        saves: sum('saves'),
        newFollowers: sum('newFollowers'),
        posts: sum('posts'),
        storyViews: sum('storyViews'),
        postViews: sum('postViews'),
        profileViews: sum('profileViews'),
        reach: sum('reach'),
        followers: Number(followerTotal.rows[0]?.count ?? 0),
      },
      // First day any view was recorded for this author. Null until the
      // first view lands; series before this date are untracked, not zero.
      viewTrackingSince: trackingSince.rows[0]?.day ?? null,
      series: points,
      topPosts: top.rows.map(row => ({
        postId: row.id,
        kind: row.kind,
        excerpt: (row.text ?? '').slice(0, 140),
        createdAt: new Date(row.created_at).toISOString(),
        likes: Number(row.like_count),
        reactions: Number(row.reaction_count),
        replies: Number(row.reply_count),
        reposts: Number(row.repost_count),
        shares: Number(row.shares),
        saves: Number(row.saves),
        views: Number(row.views),
      })),
      // Raw impressions (every serve / scroll-past, repeats included) are
      // still not recorded anywhere, so they stay untracked, never estimated.
      // Post views, profile views and reach are now tracked (deduped, one
      // viewer per post/profile per day) and appear in the series above.
      notTracked: ['impressions'],
    }
  }

  // MARK: Creator view tracking (ingestion)
  //
  // INGESTION CONTRACT — native clients emit against exactly this shape:
  //   POST /v1/creator/impressions
  //   { "events": [{ "kind": "post", "postId": "<post id>" },
  //                { "kind": "profile", "profileId": "<profile id>" }] }
  // - Batching: send up to 100 events per request; flush on app background,
  //   every ~30 s while scrolling, or when the batch fills — never one
  //   request per impression. At most 600 events per account per 5 minutes.
  // - When to emit: a feed post that actually became visible on screen
  //   (not merely loaded off-screen), and a profile screen that actually
  //   opened. Emit at most once per (viewer, target) per session; the server
  //   dedups again, but not spamming the wire is the client's job too.
  // - No client timestamp is accepted: viewed_date is the UTC date the
  //   server received the event, so a client clock can never backdate a view.
  // - Dedup: one view per viewer per post per day, one per viewer per
  //   profile per day (UNIQUE constraint; retries and double-sends insert
  //   nothing). Own views are skipped, unknown/deleted targets are skipped
  //   silently (no existence leak), and the response reports
  //   {received, recorded, skipped, duplicates} so the client can see what
  //   landed. recorded + skipped + duplicates always equals received.
  // - Privacy: viewer_actor_id is stored only because dedup and reach
  //   (distinct viewers) need it. No endpoint ever returns per-viewer rows.

  async recordImpressions(accountId: string, body: unknown) {
    // @atlas-reads actors posts profiles
    // @atlas-writes greenfield_creator_post_views greenfield_creator_profile_views
    const events = validateImpressionEvents(body)
    const now = Date.now()
    const recent = (this.impressionEvents.get(accountId) ?? []).filter(at => now - at < IMPRESSION_RATE_WINDOW_MS)
    if (recent.length + events.length > IMPRESSION_RATE_LIMIT) {
      const retryAfterSeconds = Math.max(1, Math.ceil((recent[0]! + IMPRESSION_RATE_WINDOW_MS - now) / 1000))
      throw Object.assign(new Error('Too many impression events. Try again in a few minutes.'), {code: 'RATE_LIMITED', retryAfterSeconds})
    }
    recent.push(...events.map(() => now))
    this.impressionEvents.set(accountId, recent)
    const viewer = await this.db.selectFrom('actors').select('id')
      .where('account_id', '=', accountId).where('deleted_at', 'is', null)
      .orderBy('created_at', 'asc').executeTakeFirst()
    if (!viewer) throw Object.assign(new Error('This account has no profile to view from'), {code: 'CONFLICT'})
    const viewerActorId = viewer.id
    // One row per (viewer, target, day): collapse repeats inside the batch first.
    const postIds = [...new Set(events.filter(event => event.kind === 'post').map(event => event.postId!))]
    const profileIds = [...new Set(events.filter(event => event.kind === 'profile').map(event => event.profileId!))]
    const viewedDate = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`)
    let recorded = 0
    let skipped = 0
    if (postIds.length > 0) {
      const posts = await this.db.selectFrom('posts').select(['id', 'author_actor_id'])
        .where('id', 'in', postIds).where('deleted_at', 'is', null).execute()
      const byId = new Map(posts.map(post => [post.id, post]))
      const targets = postIds.filter(id => {
        const post = byId.get(id)
        if (!post || post.author_actor_id === viewerActorId) { skipped += 1; return false }
        return true
      })
      if (targets.length > 0) {
        const inserted = await this.db.insertInto('greenfield_creator_post_views')
          .values(targets.map(postId => ({view_id: randomUUID(), post_id: postId, viewer_actor_id: viewerActorId, viewed_date: viewedDate, created_at: new Date()})))
          .onConflict(oc => oc.columns(['viewer_actor_id', 'post_id', 'viewed_date']).doNothing())
          .returning('view_id').execute()
        recorded += inserted.length
      }
    }
    if (profileIds.length > 0) {
      const profiles = await this.db.selectFrom('profiles').select(['id', 'actor_id'])
        .where('id', 'in', profileIds).where('deleted_at', 'is', null).execute()
      const byId = new Map(profiles.map(profile => [profile.id, profile]))
      const targets = profileIds.filter(id => {
        const profile = byId.get(id)
        if (!profile || profile.actor_id === viewerActorId) { skipped += 1; return false }
        return true
      })
      if (targets.length > 0) {
        const inserted = await this.db.insertInto('greenfield_creator_profile_views')
          .values(targets.map(profileId => ({view_id: randomUUID(), profile_id: profileId, viewer_actor_id: viewerActorId, viewed_date: viewedDate, created_at: new Date()})))
          .onConflict(oc => oc.columns(['viewer_actor_id', 'profile_id', 'viewed_date']).doNothing())
          .returning('view_id').execute()
        recorded += inserted.length
      }
    }
    const received = events.length
    return {received, recorded, skipped, duplicates: received - skipped - recorded}
  }

  // MARK: Payouts ledger + invoices

  async payouts(accountId: string) {
    const entries = await this.db.selectFrom('greenfield_creator_ledger_entries')
      .select(['entry_id', 'entry_kind', 'amount_minor', 'currency', 'description', 'occurred_at'])
      .where('account_id', '=', accountId).orderBy('occurred_at', 'desc').limit(200).execute()
    // Balances sum ALL ledger rows in SQL. Summing the 200-row display
    // page above was wrong the moment an account passed 200 entries
    // (fixed with Finance, migration 180, which reads the same ledger).
    // @atlas-reads greenfield_creator_ledger_entries
    const balanceRows = await sql<{currency: string; total: string}>`
      SELECT currency, SUM(amount_minor) AS total
      FROM greenfield_creator_ledger_entries
      WHERE account_id = ${accountId}
      GROUP BY currency ORDER BY currency
    `.execute(this.db)
    const balances = new Map(balanceRows.rows.map(row => [row.currency, minor(row.total)]))
    const payoutRequests = await this.db.selectFrom('greenfield_creator_payouts')
      .select(['payout_id', 'amount_minor', 'currency', 'state', 'provider_reference', 'requested_at', 'completed_at'])
      .where('account_id', '=', accountId).orderBy('requested_at', 'desc').limit(200).execute()
    const payoutsEnabled = this.monetisation?.payoutsEnabled ?? false
    return {
      provider: this.monetisation?.provider ?? null,
      payoutsEnabled,
      reason: payoutsEnabled ? null : 'No payment provider is connected to Modula yet, so nothing can be earned or paid out.',
      payoutThresholdMinor: this.monetisation?.payoutThresholdMinor ?? null,
      payoutRequests: payoutRequests.map(request => ({
        payoutId: request.payout_id,
        amountMinor: Number(request.amount_minor),
        currency: request.currency,
        state: request.state,
        providerReference: request.provider_reference,
        requestedAt: request.requested_at.toISOString(),
        completedAt: request.completed_at?.toISOString() ?? null,
      })),
      balances: [...balances.entries()].map(([currency, amountMinor]) => ({currency, amountMinor})),
      entries: entries.map(entry => ({
        entryId: entry.entry_id,
        kind: entry.entry_kind,
        amountMinor: Number(entry.amount_minor),
        currency: entry.currency,
        description: entry.description,
        occurredAt: entry.occurred_at.toISOString(),
      })),
    }
  }

  async invoices(accountId: string) {
    const rows = await this.db.selectFrom('greenfield_commerce_invoices')
      .select(['invoice_id', 'invoice_number', 'state', 'description', 'total_minor', 'currency', 'issued_at', 'paid_at'])
      .where('account_id', '=', accountId).orderBy('issued_at', 'desc').limit(200).execute()
    return {
      provider: null,
      items: rows.map(row => ({
        invoiceId: row.invoice_id,
        number: row.invoice_number,
        state: row.state,
        description: row.description,
        totalMinor: Number(row.total_minor),
        currency: row.currency,
        issuedAt: row.issued_at.toISOString(),
        paidAt: row.paid_at?.toISOString() ?? null,
      })),
    }
  }

  // MARK: Password step-up + deletion status

  async passwordStepUp(auth: {accountId: string; sessionId: string}, body: unknown) {
    // @atlas-reads greenfield_authentication_methods
    // @atlas-writes greenfield_authentication_methods greenfield_sessions
    if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('Enter your password', 'password')
    const input = body as Record<string, unknown>
    const unknownField = Object.keys(input).find(key => key !== 'password')
    if (unknownField) invalid(`Unknown field ${unknownField.slice(0, 60)}`, unknownField.slice(0, 60))
    const password = typeof input.password === 'string' ? input.password : ''
    if (!password || password.length > 1024) invalid('Enter your password', 'password')
    const now = Date.now()
    const recent = (this.attempts.get(auth.accountId) ?? []).filter(at => now - at < STEP_UP_WINDOW_MS)
    if (recent.length >= STEP_UP_ATTEMPTS) {
      // Attempts are recorded in order, so the limit lifts when the oldest attempt that still counts leaves the window.
      const retryAfterSeconds = Math.max(1, Math.ceil((recent[recent.length - STEP_UP_ATTEMPTS]! + STEP_UP_WINDOW_MS - now) / 1000))
      throw Object.assign(new Error('Too many attempts. Try again in a few minutes.'), {code: 'RATE_LIMITED', retryAfterSeconds})
    }
    const credential = await this.db.selectFrom('greenfield_password_credentials').select('password_hash').where('account_id', '=', auth.accountId).executeTakeFirst()
    if (!credential) throw Object.assign(new Error('This account has no password. Confirm with your authenticator or passkey instead.'), {code: 'CONFLICT'})
    if (!(await verifyPassword(password, credential.password_hash))) {
      recent.push(now)
      this.attempts.set(auth.accountId, recent)
      invalid('That password is not correct', 'password')
    }
    this.attempts.delete(auth.accountId)
    const method = await this.credentials.findActivePasswordMethod(auth.accountId)
    if (!method) throw Object.assign(new Error('Password sign-in is not active on this account'), {code: 'CONFLICT'})
    if (!this.sessions) throw new Error('sessions unavailable')
    await this.sessions.markRecentlyAuthenticated(auth.sessionId, auth.accountId, {authenticationMethodId: method.methodId, authenticationStrength: method.strength})
    await this.credentials.markMethodUsed(method.methodId)
    return {stepUp: true, authenticationStrength: method.strength, validForSeconds: 600}
  }

  async currentDeletion(accountId: string) {
    const row = await this.db.selectFrom('greenfield_account_data_requests')
      .select(['data_request_id', 'state', 'not_before', 'created_at'])
      .where('account_id', '=', accountId).where('request_type', '=', 'DELETE')
      .where('state', 'in', ['WAITING_RETENTION', 'DELETING'])
      .orderBy('created_at', 'desc').executeTakeFirst()
    return {
      request: row ? {
        requestId: row.data_request_id,
        state: row.state,
        requestedAt: row.created_at.toISOString(),
        scheduledFor: row.not_before?.toISOString() ?? null,
        cancellable: true,
      } : null,
      gracePeriodDays: 7,
    }
  }
}

export type ImpressionEventInput = {kind: 'post' | 'profile'; postId?: string; profileId?: string}

export function validateImpressionEvents(body: unknown): ImpressionEventInput[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('Send an events list', 'events')
  const input = body as Record<string, unknown>
  const unknownField = Object.keys(input).find(key => key !== 'events')
  if (unknownField) invalid(`Unknown field ${unknownField.slice(0, 60)}`, unknownField.slice(0, 60))
  const events = input.events
  if (!Array.isArray(events) || events.length === 0) invalid('Send at least one impression event', 'events')
  if (events.length > IMPRESSION_BATCH_LIMIT) invalid(`Send at most ${IMPRESSION_BATCH_LIMIT} impression events per request`, 'events')
  return events.map((event, index) => {
    const field = `events[${index}]`
    if (!event || typeof event !== 'object' || Array.isArray(event)) invalid('Each impression event needs a kind and a target', field)
    const raw = event as Record<string, unknown>
    if (raw.kind !== 'post' && raw.kind !== 'profile') invalid('Impression kind must be post or profile', field)
    const idField = raw.kind === 'post' ? 'postId' : 'profileId'
    const unknownEventField = Object.keys(raw).find(key => key !== 'kind' && key !== idField)
    if (unknownEventField) invalid(`Unknown field ${unknownEventField.slice(0, 60)}`, field)
    const targetId = raw[idField]
    if (typeof targetId !== 'string' || targetId.length === 0 || targetId.length > 128) invalid(`Impression ${idField} must be a non-empty id`, field)
    return raw.kind === 'post' ? {kind: 'post' as const, postId: targetId} : {kind: 'profile' as const, profileId: targetId}
  })
}

export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@')
  if (!domain) return '***'
  return `${local.slice(0, 2)}***@${domain}`
}

export function parseRelationListQuery(kind: RelationListKind, query: unknown): {
  limit: number
  cursor: {since: string; id: string} | null
  search: string | null
} {
  if (query === undefined || query === null) return {limit: RELATION_LIST_MAX_LIMIT, cursor: null, search: null}
  if (typeof query !== 'object' || Array.isArray(query)) invalid('Invalid list query', 'query')
  const input = query as Record<string, unknown>
  // The account comes only from the session: an accountId (or anything else
  // unexpected) is refused, never silently ignored.
  const unknownField = Object.keys(input).find(key => !['limit', 'cursor', 'q'].includes(key))
  if (unknownField) invalid(`Unknown field ${unknownField.slice(0, 60)}`, unknownField.slice(0, 60))

  let limit = RELATION_LIST_MAX_LIMIT
  if (input.limit !== undefined) {
    const raw = typeof input.limit === 'number' ? String(input.limit) : input.limit
    if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) invalid('Page size must be a whole number', 'limit')
    limit = Number(raw)
    if (limit < 1 || limit > RELATION_LIST_MAX_LIMIT) invalid(`Page size must be between 1 and ${RELATION_LIST_MAX_LIMIT}`, 'limit')
  }

  let search: string | null = null
  if (input.q !== undefined) {
    if (typeof input.q !== 'string') invalid('Search must be text', 'q')
    const trimmed = input.q.trim().replace(/^@/, '')
    if (trimmed.length > 80) invalid('Search is too long', 'q')
    search = trimmed || null
  }

  return {limit, cursor: decodeRelationCursor(kind, input.cursor), search}
}

function encodeRelationCursor(kind: RelationListKind, row: RelationRow): string {
  return Buffer.from(JSON.stringify({v: 1, k: kind, s: row.since, i: row.relation_id})).toString('base64url')
}

function decodeRelationCursor(kind: RelationListKind, value: unknown): {since: string; id: string} | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 512) invalid('Invalid cursor', 'cursor')
  let parsed: any
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
  } catch {
    invalid('Invalid cursor', 'cursor')
  }
  // A cursor belongs to the list that issued it, and only to the exact
  // timestamp shape the server writes — anything else is refused before
  // it can reach a cast in SQL.
  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || parsed.k !== kind
    || !isRelationCursorTimestamp(parsed.s)
    || typeof parsed.i !== 'string' || !parsed.i || parsed.i.length > 128 || /[\u0000-\u001f]/.test(parsed.i)) {
    invalid('Invalid cursor', 'cursor')
  }
  return {since: parsed.s, id: parsed.i}
}

function isRelationCursorTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  // Components are checked by hand, never with Date.parse: it rolls a
  // forged 2026-02-30 over into March and accepts year 0000, and both
  // then fail the timestamptz cast in Postgres as a 500 instead of a
  // validation error. There is no year zero, and the server only ever
  // writes HH24:MI:SS, so 24:00 and a leap second are refused too.
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return day <= daysInMonth[month - 1]!
}

function likePattern(search: string): string {
  // A person called "100%" is searchable as text, not as a wildcard.
  return `%${search.replace(/[\\%_]/g, '\\$&')}%`
}

function invalid(message: string, field: string): never {
  throw Object.assign(new Error(message), {code: 'VALIDATION_FAILED', field})
}
