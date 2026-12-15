import type {ModulaDb} from '../../database/client.js'
import {moduleError} from '../../modules/module-errors.js'
import {channelExcludedActorIds} from '../channels/visibility.js'
import {FeedService} from './service.js'

/**
 * One registry for everything pinnable (X audit find 404).
 *
 * Feeds (built-in and custom -- a list of identities in Modula IS a custom
 * feed with an identities rule, there is no second lists store to mirror),
 * curated topic feeds, communities you belong to and channels you own or
 * follow, in one answer with one pin order.
 *
 * No new table: greenfield_feed_pins already holds per-account ordered pins.
 * Non-feeds pin under namespaced ids (topic:<slug>, community:<id>,
 * channel:<id>); built-in feed ids are slugs and custom feed ids are UUIDs,
 * so a namespaced id can never collide with a feed, and the one position
 * column is the one order every surface reads. Feed pins made anywhere else
 * appear here because they are the same rows, not a copy.
 *
 * Permissions are the canonical ones, not new rules: communities are active
 * memberships only (a private or non-discoverable community you do not
 * belong to never surfaces), channels exclude blocked/muted owners through
 * channelExcludedActorIds, topics are the enabled curated registry, feeds
 * are exactly listMyFeeds. A pin whose destination has gone (deleted,
 * left, disabled) is reported as stale and can be removed -- never silently
 * dropped, never rendered as if it still worked.
 */

export const PIN_KINDS = ['feed', 'topic', 'community', 'channel'] as const
export type PinKind = (typeof PIN_KINDS)[number]
export const MAX_REGISTRY_PINS = 50
const SECTION_CAP = 100

export type RegistryItemDto = {
  /** Stable registry key: the pin id itself. */
  key: string
  kind: PinKind
  targetId: string
  title: string
  detail: string
  icon: string | null
  pinned: boolean
  position: number | null
  /** Pinned, but the destination is gone or no longer yours to see. */
  stale: boolean
}

export type PinRegistryDto = {
  pinned: RegistryItemDto[]
  sections: Array<{kind: PinKind; title: string; items: RegistryItemDto[]}>
  pinCap: number
  note: string
}

export function pinKey(kind: PinKind, targetId: string): string {
  return kind === 'feed' ? targetId : `${kind}:${targetId}`
}

export function parsePinKey(key: string): {kind: PinKind; targetId: string} {
  for (const kind of ['topic', 'community', 'channel'] as const) {
    if (key.startsWith(`${kind}:`)) return {kind, targetId: key.slice(kind.length + 1)}
  }
  return {kind: 'feed', targetId: key}
}

export function validatePinKind(raw: string): PinKind {
  if (!(PIN_KINDS as readonly string[]).includes(raw)) {
    throw moduleError('VALIDATION_FAILED', 'kind must be one of feed, topic, community, channel')
  }
  return raw as PinKind
}

export class PinRegistryService {
  private readonly feeds: FeedService
  constructor(private readonly db: ModulaDb, publicApiUrl = '') {
    this.feeds = new FeedService(db, publicApiUrl)
  }

  async registry(accountId: string, actorId: string): Promise<PinRegistryDto> {
    const [pins, feedRows, topics, communities, channels] = await Promise.all([
      this.feeds.listPins(accountId),
      this.feeds.listMyFeeds(accountId, actorId),
      this.topicItems(),
      this.communityItems(actorId),
      this.channelItems(actorId),
    ])
    const position = new Map(pins.map(pin => [pin.feedId, pin.position]))
    const mark = (item: Omit<RegistryItemDto, 'pinned' | 'position' | 'stale'>): RegistryItemDto => ({
      ...item, pinned: position.has(item.key), position: position.get(item.key) ?? null, stale: false,
    })
    const sections: PinRegistryDto['sections'] = [
      {kind: 'feed', title: 'Feeds and lists', items: feedRows.map(feed => mark({
        key: feed.id, kind: 'feed', targetId: feed.id, title: feed.title,
        detail: feed.description, icon: feed.icon,
      }))},
      {kind: 'topic', title: 'Topics', items: topics.map(mark)},
      {kind: 'community', title: 'Communities', items: communities.map(mark)},
      {kind: 'channel', title: 'Channels', items: channels.map(mark)},
    ]
    const known = new Map(sections.flatMap(section => section.items).map(item => [item.key, item]))
    const pinned = pins.map(pin => known.get(pin.feedId) ?? {
      key: pin.feedId, ...parsePinKey(pin.feedId),
      title: 'No longer available',
      detail: 'This pin points at something deleted, left or switched off. Remove it when you like.',
      icon: null, pinned: true, position: pin.position, stale: true,
    })
    return {
      pinned, sections, pinCap: MAX_REGISTRY_PINS,
      note: 'A list of identities in Modula is a custom feed, so lists live under Feeds and lists. One pin order, shared by every surface.',
    }
  }

  async pin(accountId: string, actorId: string, kind: PinKind, targetId: string): Promise<RegistryItemDto> {
    if (!targetId || targetId.length > 190) throw moduleError('VALIDATION_FAILED', 'Unknown destination')
    const key = pinKey(kind, targetId)
    const pins = await this.feeds.listPins(accountId)
    if (!pins.some(pin => pin.feedId === key) && pins.length >= MAX_REGISTRY_PINS) {
      throw moduleError('VALIDATION_FAILED', `At most ${MAX_REGISTRY_PINS} pins. Unpin something first.`)
    }
    if (kind === 'feed') {
      // Only a feed this account can actually see (built-in, own or
      // followed) may pin here; the bare pin path accepts any existing
      // custom feed id, which would mint an instantly stale pin.
      const visible = await this.feeds.listMyFeeds(accountId, actorId)
      if (!visible.some(feed => feed.id === targetId)) throw moduleError('NOT_FOUND', 'That destination is not yours to pin')
      await this.feeds.pinFeed(accountId, targetId)
    } else {
      const items = kind === 'topic' ? await this.topicItems()
        : kind === 'community' ? await this.communityItems(actorId)
        : await this.channelItems(actorId)
      if (!items.some(item => item.key === key)) throw moduleError('NOT_FOUND', 'That destination is not yours to pin')
      await this.insertPin(accountId, key)
    }
    const registry = await this.registry(accountId, actorId)
    const item = registry.pinned.find(row => row.key === key)
    if (!item) throw moduleError('NOT_FOUND', 'That destination is not yours to pin')
    return item
  }

  async unpin(accountId: string, kind: PinKind, targetId: string): Promise<{key: string; unpinned: boolean}> {
    const key = pinKey(kind, targetId)
    return {key, unpinned: await this.feeds.unpinFeed(accountId, key)}
  }

  /** Reorder the pinned set as one list. Every key must be a current pin. */
  async reorder(accountId: string, actorId: string, rawKeys: unknown): Promise<PinRegistryDto> {
    if (!Array.isArray(rawKeys) || rawKeys.some(key => typeof key !== 'string')) {
      throw moduleError('VALIDATION_FAILED', 'keys must be the pinned keys in their new order')
    }
    const keys = rawKeys as string[]
    if (new Set(keys).size !== keys.length) throw moduleError('VALIDATION_FAILED', 'keys must not repeat')
    await this.db.transaction().execute(async trx => {
      const pins = await trx.selectFrom('greenfield_feed_pins').select('feed_id')
        .where('account_id', '=', accountId).forUpdate().execute()
      const current = new Set(pins.map(pin => pin.feed_id))
      if (keys.length !== current.size || keys.some(key => !current.has(key))) {
        throw moduleError('VALIDATION_FAILED', 'keys must be exactly your current pins. Reload and try again.')
      }
      for (const [index, key] of keys.entries()) {
        await trx.updateTable('greenfield_feed_pins').set({position: index})
          .where('account_id', '=', accountId).where('feed_id', '=', key).execute()
      }
    })
    return this.registry(accountId, actorId)
  }

  private async insertPin(accountId: string, key: string): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const existing = await trx.selectFrom('greenfield_feed_pins').select('feed_id')
        .where('account_id', '=', accountId).where('feed_id', '=', key).executeTakeFirst()
      if (existing) return
      const max = await trx.selectFrom('greenfield_feed_pins')
        .select(eb => eb.fn.max<number>('position').as('maxPosition'))
        .where('account_id', '=', accountId).executeTakeFirst()
      await trx.insertInto('greenfield_feed_pins')
        .values({account_id: accountId, feed_id: key, module_id: null, position: (max?.maxPosition ?? -1) + 1, pinned_at: new Date()})
        .onConflict(oc => oc.columns(['account_id', 'feed_id']).doNothing()).execute()
    })
  }

  private async topicItems() {
    const rows = await this.db.selectFrom('greenfield_topic_feeds').selectAll()
      .where('enabled', '=', true).where('deleted_at', 'is', null)
      .orderBy('sort_order', 'asc').orderBy('slug', 'asc').limit(SECTION_CAP).execute()
    return rows.map(row => ({
      key: pinKey('topic', row.slug), kind: 'topic' as const, targetId: row.slug,
      title: row.title, detail: row.description, icon: row.icon,
    }))
  }

  private async communityItems(actorId: string) {
    const rows = await this.db.selectFrom('greenfield_communities as community')
      .innerJoin('greenfield_community_memberships as membership', join => join
        .onRef('membership.community_id', '=', 'community.community_id')
        .on('membership.actor_id', '=', actorId).on('membership.status', '=', 'active'))
      .select(['community.community_id', 'community.name', 'community.description'])
      .where('community.deleted_at', 'is', null)
      .orderBy('community.name', 'asc').limit(SECTION_CAP).execute()
    return rows.map(row => ({
      key: pinKey('community', row.community_id), kind: 'community' as const,
      targetId: row.community_id, title: row.name, detail: row.description, icon: null,
    }))
  }

  private async channelItems(actorId: string) {
    const excluded = await channelExcludedActorIds(this.db, actorId)
    let query = this.db.selectFrom('greenfield_broadcast_channels as channel')
      .select(['channel.channel_id', 'channel.title', 'channel.description', 'channel.icon'])
      .where('channel.deleted_at', 'is', null)
      .where(({eb, or, exists, selectFrom}) => or([
        eb('channel.owner_actor_id', '=', actorId),
        exists(selectFrom('greenfield_broadcast_channel_follows as follow')
          .select('follow.channel_id').whereRef('follow.channel_id', '=', 'channel.channel_id')
          .where('follow.actor_id', '=', actorId)),
      ]))
    if (excluded.size > 0) query = query.where('channel.owner_actor_id', 'not in', [...excluded])
    const rows = await query.orderBy('channel.title', 'asc').limit(SECTION_CAP).execute()
    return rows.map(row => ({
      key: pinKey('channel', row.channel_id), kind: 'channel' as const,
      targetId: row.channel_id, title: row.title, detail: row.description, icon: row.icon,
    }))
  }
}
