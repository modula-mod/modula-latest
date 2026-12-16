import type {AppConfig} from '../../config/env.js'
import type {ModulaDb} from '../../database/client.js'
import {BroadcastChannelService} from './service.js'
import {channelExcludedActorIds} from './visibility.js'

/**
 * Finds 990 + 579 (server slice) — subscriptions you can take with you,
 * and background freshness on a tiny budget.
 *
 * Broadcast channels are already public reads in this codebase (no
 * visibility column; unauthenticated list/get/messages, see
 * channels/visibility.ts), so a stable public Atom address per channel
 * creates no new exposure: it carries exactly the non-deleted messages
 * the public JSON read already returns, and a deleted channel or message
 * leaves the feed on the next request. That stable address is the
 * foundation find 990 depends on. On top of it:
 *
 * - One standard OPML 2.0 export of the caller's channel subscriptions.
 *   Channels that are deleted, or whose owner the caller blocked or muted
 *   (or who blocked the caller), are excluded and counted plainly — never
 *   written into the file. There are no private or tokenised channel
 *   feeds to leak; feed addresses carry no query, token or credential.
 * - A previewed import: a strict, bounded OPML parser (size and outline
 *   limits, DOCTYPE/ENTITY refused outright, no external fetch of any
 *   kind) classifies every outline as new / alreadySubscribed / owned /
 *   unavailable / unsupported / invalid / duplicate. External feed
 *   addresses are reported as unsupported, never fetched, so an import
 *   cannot be used to probe internal or third-party addresses. Nothing is
 *   subscribed until the confirm call, which re-parses and re-checks
 *   everything server-side and follows only still-new channels through
 *   the canonical follow path (audit + outbox included).
 * - Find 579's compact delta for the same subscriptions: an
 *   identity-scoped, cursor-based background refresh carrying an unread
 *   notification count and at most 20 truncated channel headlines, no
 *   media bytes or URLs, with a hard payload budget well under 100 KB.
 *   A first call without a cursor is a baseline, not a backlog dump.
 *   The client still reconciles in the foreground; nothing here promises
 *   the operating system will run a background task.
 *
 * No migration: every read is derived from the existing channel, follow,
 * message, notification, block and mute tables. OPML carries no read
 * state, and this slice does not pretend otherwise.
 */

export const OPML_MAX_BYTES = 262_144
export const OPML_MAX_OUTLINES = 500
export const DELTA_MAX_ITEMS = 20
export const DELTA_BUDGET_BYTES = 90_000
const ATOM_MAX_ENTRIES = 50
const HEADLINE_MAX_CHARS = 140

function fail(message: string): never {
  throw Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

export function escapeXml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-fA-F]{1,6});/g, (whole, entity: string) => {
    if (entity === 'amp') return '&'
    if (entity === 'lt') return '<'
    if (entity === 'gt') return '>'
    if (entity === 'quot') return '"'
    if (entity === 'apos') return "'"
    const code = entity.startsWith('#x') ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10)
    return Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

export type OpmlOutline = {title: string | null; xmlUrl: string}

/**
 * Strict OPML outline extraction. This deliberately is not a general XML
 * parser: DOCTYPE and ENTITY declarations are refused (no entity
 * expansion, no external entities), the document and outline counts are
 * bounded, and only `outline` elements carrying an `xmlUrl` attribute are
 * read. Attribute values must be quoted; unquoted or malformed outlines
 * are skipped rather than guessed at.
 */
export function parseOpml(input: unknown): OpmlOutline[] {
  if (typeof input !== 'string' || input.trim().length === 0) fail('opml must be a non-empty string')
  if (Buffer.byteLength(input, 'utf8') > OPML_MAX_BYTES) fail(`opml must be at most ${OPML_MAX_BYTES} bytes`)
  if (/<!DOCTYPE/i.test(input) || /<!ENTITY/i.test(input)) fail('opml with DOCTYPE or ENTITY declarations is not accepted')
  if (!/<opml[\s>]/i.test(input)) fail('opml must be an OPML document')
  const outlines: OpmlOutline[] = []
  const outlinePattern = /<outline\b([^>]*)>/gi
  let match: RegExpExecArray | null
  while ((match = outlinePattern.exec(input)) !== null) {
    const attributes = new Map<string, string>()
    const attributePattern = /([A-Za-z_][\w.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
    let attribute: RegExpExecArray | null
    while ((attribute = attributePattern.exec(match[1] ?? '')) !== null) {
      attributes.set(attribute[1]!.toLowerCase(), decodeXmlEntities(attribute[2] ?? attribute[3] ?? ''))
    }
    const xmlUrl = attributes.get('xmlurl')?.trim()
    if (!xmlUrl) continue
    outlines.push({title: (attributes.get('title') ?? attributes.get('text') ?? '').trim() || null, xmlUrl})
    if (outlines.length > OPML_MAX_OUTLINES) fail(`opml must contain at most ${OPML_MAX_OUTLINES} subscriptions`)
  }
  return outlines
}

export type ImportEntryStatus =
  | 'new' | 'alreadySubscribed' | 'owned' | 'unavailable' | 'unsupported' | 'invalid' | 'duplicate'

export type ImportEntry = {
  xmlUrl: string
  title: string | null
  status: ImportEntryStatus
  channelId: string | null
  channelTitle: string | null
  reason: string | null
}

function truncate(value: string, max: number): string {
  const chars = [...value.trim()]
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`
}

type DeltaCursor = {c: string; id: string}

function encodeDeltaCursor(cursor: DeltaCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

function decodeDeltaCursor(raw: string | null): DeltaCursor | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<DeltaCursor>
    if (typeof parsed.c !== 'string' || typeof parsed.id !== 'string' || Number.isNaN(new Date(parsed.c).getTime())) {
      fail('Invalid cursor')
    }
    return {c: parsed.c, id: parsed.id}
  } catch (error) {
    if (error instanceof Error && (error as Error & {code?: string}).code === 'VALIDATION_FAILED') throw error
    return fail('Invalid cursor')
  }
}

export class ChannelPortableFeedsService {
  constructor(
    private readonly db: ModulaDb,
    private readonly config: AppConfig,
  ) {}

  private apiBase(): string {
    return this.config.publicApiUrl.replace(/\/+$/, '')
  }

  feedUrl(channelId: string): string {
    return `${this.apiBase()}/v1/channels/${encodeURIComponent(channelId)}/feed.atom`
  }

  /** The public Atom feed, or null when the channel is missing or deleted. */
  async atomFeed(channelId: string): Promise<string | null> {
    const channel = await this.db.selectFrom('greenfield_broadcast_channels').selectAll()
      .where('channel_id', '=', channelId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!channel) return null
    const [messages, owner] = await Promise.all([
      this.db.selectFrom('greenfield_broadcast_channel_messages').selectAll()
        .where('channel_id', '=', channelId).where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc').orderBy('message_id', 'desc')
        .limit(ATOM_MAX_ENTRIES).execute(),
      this.db.selectFrom('profiles').select(['handle', 'display_name'])
        .where('actor_id', '=', channel.owner_actor_id).where('deleted_at', 'is', null).executeTakeFirst(),
    ])
    const self = this.feedUrl(channelId)
    const updated = (messages[0]?.updated_at ?? channel.updated_at).toISOString()
    const author = owner ? `\n  <author><name>${escapeXml(owner.display_name)}</name></author>` : ''
    const entries = messages.map(message => {
      const headline = message.text?.trim()
        ? truncate(message.text, HEADLINE_MAX_CHARS)
        : `${message.kind} announcement`
      const summary = message.text?.trim() ? `\n    <summary type="text">${escapeXml(message.text)}</summary>` : ''
      let enclosure = ''
      if (message.media_url) {
        try {
          const url = new URL(message.media_url)
          if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) {
            const type = message.media_mime_type ? ` type="${escapeXml(message.media_mime_type)}"` : ''
            enclosure = `\n    <link rel="enclosure" href="${escapeXml(url.toString())}"${type}/>`
          }
        } catch { /* a malformed stored URL is omitted, never emitted raw */ }
      }
      return [
        '  <entry>',
        `    <id>urn:modula:channel-message:${escapeXml(message.message_id)}</id>`,
        `    <title type="text">${escapeXml(headline)}</title>`,
        `    <published>${message.created_at.toISOString()}</published>`,
        `    <updated>${message.updated_at.toISOString()}</updated>${summary}${enclosure}`,
        '  </entry>',
      ].join('\n')
    })
    return [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<feed xmlns="http://www.w3.org/2005/Atom">',
      `  <id>urn:modula:channel:${escapeXml(channel.channel_id)}</id>`,
      `  <title type="text">${escapeXml(channel.title)}</title>`,
      ...(channel.description ? [`  <subtitle type="text">${escapeXml(channel.description)}</subtitle>`] : []),
      `  <updated>${updated}</updated>`,
      `  <link rel="self" type="application/atom+xml" href="${escapeXml(self)}"/>`,
      `  <link rel="alternate" type="application/json" href="${escapeXml(`${this.apiBase()}/v1/channels/${encodeURIComponent(channelId)}`)}"/>${author}`,
      ...entries,
      '</feed>',
      '',
    ].join('\n')
  }

  async exportOpml(actorId: string): Promise<{opml: string; included: number; excluded: number}> {
    const follows = await this.db.selectFrom('greenfield_broadcast_channel_follows').select('channel_id')
      .where('actor_id', '=', actorId).execute()
    const excludedOwners = await channelExcludedActorIds(this.db, actorId)
    const channels = follows.length === 0 ? [] : await this.db.selectFrom('greenfield_broadcast_channels')
      .select(['channel_id', 'owner_actor_id', 'title', 'description'])
      .where('channel_id', 'in', follows.map(row => row.channel_id))
      .where('deleted_at', 'is', null).execute()
    const included = channels
      .filter(channel => !excludedOwners.has(channel.owner_actor_id))
      .sort((a, b) => a.title.localeCompare(b.title) || a.channel_id.localeCompare(b.channel_id))
    const outlines = included.map(channel =>
      `    <outline text="${escapeXml(channel.title)}" title="${escapeXml(channel.title)}" type="rss" xmlUrl="${escapeXml(this.feedUrl(channel.channel_id))}"${channel.description ? ` description="${escapeXml(channel.description)}"` : ''}/>`)
    const opml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<opml version="2.0">',
      '  <head><title>modula channel subscriptions</title></head>',
      '  <body>',
      ...outlines,
      '  </body>',
      '</opml>',
      '',
    ].join('\n')
    return {opml, included: included.length, excluded: follows.length - included.length}
  }

  /** Classify an OPML import without subscribing to anything or fetching any address. */
  async previewImport(actorId: string, input: unknown): Promise<{entries: ImportEntry[]; counts: Record<ImportEntryStatus, number>}> {
    const outlines = parseOpml(input)
    const apiOrigin = new URL(this.apiBase()).origin
    const seen = new Set<string>()
    type Draft = ImportEntry & {wantedChannelId: string | null}
    const drafts: Draft[] = outlines.map(outline => {
      const base = {xmlUrl: outline.xmlUrl, title: outline.title, channelId: null, channelTitle: null, wantedChannelId: null}
      let url: URL
      try {
        url = new URL(outline.xmlUrl)
      } catch {
        return {...base, status: 'invalid' as const, reason: 'Not a valid address'}
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return {...base, status: 'invalid' as const, reason: 'Only http and https feed addresses are accepted'}
      }
      if (url.username || url.password || url.search || url.hash) {
        return {...base, status: 'invalid' as const, reason: 'Tokenised or credentialed addresses are not accepted'}
      }
      const key = url.toString()
      if (seen.has(key)) return {...base, status: 'duplicate' as const, reason: 'Listed more than once in this file'}
      seen.add(key)
      const path = /^\/v1\/channels\/([^/]+)\/feed\.atom$/.exec(url.pathname)
      if (url.origin !== apiOrigin || !path) {
        return {...base, status: 'unsupported' as const, reason: 'Only modula channel feeds can be subscribed here; external addresses are never fetched'}
      }
      let channelId: string
      try {
        channelId = decodeURIComponent(path[1]!)
      } catch {
        return {...base, status: 'invalid' as const, reason: 'Malformed channel address'}
      }
      return {...base, status: 'new' as const, reason: null, wantedChannelId: channelId}
    })

    const wanted = [...new Set(drafts.map(draft => draft.wantedChannelId).filter((id): id is string => Boolean(id)))]
    const [channels, follows, excludedOwners] = await Promise.all([
      wanted.length === 0 ? Promise.resolve([]) : this.db.selectFrom('greenfield_broadcast_channels')
        .select(['channel_id', 'owner_actor_id', 'title'])
        .where('channel_id', 'in', wanted).where('deleted_at', 'is', null).execute(),
      this.db.selectFrom('greenfield_broadcast_channel_follows').select('channel_id')
        .where('actor_id', '=', actorId).execute(),
      channelExcludedActorIds(this.db, actorId),
    ])
    const byId = new Map(channels.map(channel => [channel.channel_id, channel]))
    const subscribed = new Set(follows.map(row => row.channel_id))
    const entries: ImportEntry[] = drafts.map(({wantedChannelId, ...entry}) => {
      if (!wantedChannelId) return entry
      const channel = byId.get(wantedChannelId)
      // Missing, deleted and block/mute-hidden channels read identically,
      // exactly as the canonical channel read treats them.
      if (!channel || excludedOwners.has(channel.owner_actor_id)) {
        return {...entry, status: 'unavailable', reason: 'This channel is not available'}
      }
      const named = {...entry, channelId: channel.channel_id, channelTitle: channel.title}
      if (channel.owner_actor_id === actorId) return {...named, status: 'owned', reason: 'You own this channel'}
      if (subscribed.has(channel.channel_id)) return {...named, status: 'alreadySubscribed', reason: null}
      return {...named, status: 'new', reason: null}
    })
    const counts: Record<ImportEntryStatus, number> = {
      new: 0, alreadySubscribed: 0, owned: 0, unavailable: 0, unsupported: 0, invalid: 0, duplicate: 0,
    }
    for (const entry of entries) counts[entry.status] += 1
    return {entries, counts}
  }

  /** Confirm an import: re-check everything, follow only still-new channels. */
  async confirmImport(
    accountId: string,
    actorId: string,
    input: unknown,
    context: {requestId?: string} = {},
  ): Promise<{subscribed: string[]; skipped: ImportEntry[]; counts: Record<ImportEntryStatus, number>}> {
    const preview = await this.previewImport(actorId, input)
    const channels = new BroadcastChannelService(this.db, this.config)
    const subscribed: string[] = []
    const skipped: ImportEntry[] = []
    for (const entry of preview.entries) {
      if (entry.status !== 'new' || !entry.channelId) {
        skipped.push(entry)
        continue
      }
      try {
        await channels.followChannel(accountId, actorId, entry.channelId, {
          accountId, requestId: context.requestId, correlationId: context.requestId,
        })
        subscribed.push(entry.channelId)
      } catch {
        // Deleted, blocked or otherwise changed between preview and
        // confirm: reported, never forced and never silently dropped.
        skipped.push({...entry, status: 'unavailable', channelTitle: null, reason: 'This channel is not available'})
      }
    }
    return {subscribed, skipped, counts: preview.counts}
  }

  /**
   * Find 579: one compact, identity-scoped background delta. Counts and
   * truncated headlines only — no media, no message bodies beyond a
   * headline, nothing private or encrypted. Without a cursor this is a
   * baseline (counts plus the current cursor), never a backlog.
   */
  async backgroundDelta(actorId: string, rawCursor: string | null): Promise<{
    cursor: string | null
    hasMore: boolean
    unreadNotificationCount: number
    items: Array<{channelId: string; channelTitle: string; messageId: string; kind: string; headline: string; createdAt: string}>
    budgetBytes: number
    payloadBytes: number
  }> {
    const cursor = decodeDeltaCursor(rawCursor)
    const excludedOwners = await channelExcludedActorIds(this.db, actorId)

    let unreadQuery = this.db.selectFrom('notifications')
      .select(({fn}) => fn.countAll<number>().as('count'))
      .where('recipient_actor_id', '=', actorId)
      .where('read_at', 'is', null)
      .where('deleted_at', 'is', null)
    if (excludedOwners.size > 0) {
      // Same rule as the notification list: blocked/muted actors are out,
      // a reaction group survives its latest actor being excluded.
      unreadQuery = unreadQuery.where(({eb, or}) => or([
        eb('actor_id', 'is', null),
        eb('actor_id', 'not in', [...excludedOwners]),
        eb('dedupe_key', 'like', 'social:reaction:post:%'),
      ]))
    }
    const unread = Number((await unreadQuery.executeTakeFirstOrThrow()).count)

    const followed = await this.db.selectFrom('greenfield_broadcast_channel_follows as follow')
      .innerJoin('greenfield_broadcast_channels as channel', join =>
        join.onRef('channel.channel_id', '=', 'follow.channel_id').on('channel.deleted_at', 'is', null))
      .select(['channel.channel_id as channel_id', 'channel.title as title', 'channel.owner_actor_id as owner_actor_id'])
      .where('follow.actor_id', '=', actorId).execute()
    const visible = followed.filter(channel => !excludedOwners.has(channel.owner_actor_id))
    const titles = new Map(visible.map(channel => [channel.channel_id, channel.title]))

    let items: Array<{channelId: string; channelTitle: string; messageId: string; kind: string; headline: string; createdAt: string}> = []
    let nextCursor: DeltaCursor | null = cursor
    let hasMore = false
    if (visible.length > 0 && !cursor) {
      const latest = await this.db.selectFrom('greenfield_broadcast_channel_messages')
        .select(['message_id', 'created_at'])
        .where('channel_id', 'in', visible.map(channel => channel.channel_id))
        .where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc').orderBy('message_id', 'desc')
        .executeTakeFirst()
      nextCursor = latest ? {c: latest.created_at.toISOString(), id: latest.message_id} : null
    } else if (visible.length > 0 && cursor) {
      const at = new Date(cursor.c)
      const rows = await this.db.selectFrom('greenfield_broadcast_channel_messages').selectAll()
        .where('channel_id', 'in', visible.map(channel => channel.channel_id))
        .where('deleted_at', 'is', null)
        .where(({eb, or, and}) => or([
          eb('created_at', '>', at),
          and([eb('created_at', '=', at), eb('message_id', '>', cursor.id)]),
        ]))
        .orderBy('created_at', 'asc').orderBy('message_id', 'asc')
        .limit(DELTA_MAX_ITEMS + 1).execute()
      hasMore = rows.length > DELTA_MAX_ITEMS
      const page = hasMore ? rows.slice(0, DELTA_MAX_ITEMS) : rows
      items = page.map(row => ({
        channelId: row.channel_id,
        channelTitle: truncate(titles.get(row.channel_id) ?? '', 80),
        messageId: row.message_id,
        kind: row.kind,
        headline: row.text?.trim() ? truncate(row.text, HEADLINE_MAX_CHARS) : `${row.kind} announcement`,
        createdAt: row.created_at.toISOString(),
      }))
      const last = page[page.length - 1]
      if (last) nextCursor = {c: last.created_at.toISOString(), id: last.message_id}
    }

    const build = () => ({
      cursor: nextCursor ? encodeDeltaCursor(nextCursor) : null,
      hasMore,
      unreadNotificationCount: unread,
      items,
      budgetBytes: DELTA_BUDGET_BYTES,
      payloadBytes: 0,
    })
    // The caps above already keep this far under budget; trim defensively
    // so the stated budget is a guarantee, not an estimate. Trimming
    // rewinds the cursor so trimmed headlines are offered again.
    let result = build()
    while (Buffer.byteLength(JSON.stringify(result), 'utf8') > DELTA_BUDGET_BYTES && items.length > 0) {
      items = items.slice(0, -1)
      hasMore = true
      const last = items[items.length - 1]
      nextCursor = last ? {c: last.createdAt, id: last.messageId} : cursor
      result = build()
    }
    result.payloadBytes = Buffer.byteLength(JSON.stringify(result), 'utf8')
    return result
  }
}
