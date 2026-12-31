import type {NotificationDto, NotificationFallbackDto} from '@modula/api-contracts'

/**
 * Find 449 — fallback rendering for notification types a client does not
 * know yet (the versioned-features doctrine at the API layer).
 *
 * A client that sends `supportedTypes` declares every notification type it
 * can render natively, plus implicit support for fallback version 1. Any
 * other row — a known type this client predates, or a type this server
 * build does not know at all — is replaced wholesale with a minimal
 * fallback card. The replacement is the security boundary: the original
 * body, title, actor, resource, dedupe key, priority reason and stored
 * deep link never reach a client that cannot render the type, and the
 * fallback carries no actions, so it can never fake one it cannot perform.
 * Clients that send no `supportedTypes` keep the legacy response exactly.
 */

const TYPE_TOKEN = /^[a-z][a-z0-9_]{0,63}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_SUPPORTED_TYPES = 64

export type NotificationFallbackLocale = NotificationFallbackDto['locale']

function validation(message: string): Error {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED' as const})
}

/** Null when the client did not negotiate; throws on a malformed list. */
export function parseSupportedNotificationTypes(value: unknown): ReadonlySet<string> | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw validation('supportedTypes must be a comma-separated list')
  const tokens = value.split(',').map(token => token.trim()).filter(Boolean)
  if (tokens.length === 0) throw validation('supportedTypes must name at least one type')
  if (tokens.length > MAX_SUPPORTED_TYPES) throw validation(`supportedTypes must name at most ${MAX_SUPPORTED_TYPES} types`)
  for (const token of tokens) {
    if (!TYPE_TOKEN.test(token)) throw validation('supportedTypes contains an invalid type name')
  }
  return new Set(tokens)
}

/** Explicit `locale` first, then the first Accept-Language tag. Romanian
 * and en-GB are the locales Modula writes today; anything else is en-GB,
 * stated in the response rather than pretended. */
export function resolveNotificationLocale(locale: unknown, acceptLanguage: unknown): NotificationFallbackLocale {
  const candidate = typeof locale === 'string' && locale.trim()
    ? locale.trim()
    : typeof acceptLanguage === 'string'
      ? acceptLanguage.split(',')[0]?.split(';')[0]?.trim() ?? ''
      : ''
  return /^ro\b|^ro[-_]/i.test(candidate) ? 'ro' : 'en-GB'
}

type Template = (count: number) => {title: string; body: string}

/**
 * Server templates per known type. Text is written from the type and the
 * aggregate count alone — never from the stored body, title or actor — so
 * a template cannot leak content the old client should not show. Adding a
 * notification type means adding its template here in the same change;
 * until then it renders as the honest unknown card below.
 */
const TEMPLATES: Record<string, Record<NotificationFallbackLocale, Template>> = {
  follow: {
    'en-GB': () => ({title: 'New follower', body: 'Someone started following you.'}),
    ro: () => ({title: 'Urmăritor nou', body: 'Cineva a început să te urmărească.'}),
  },
  like: {
    'en-GB': count => ({
      title: 'Reactions',
      body: count > 1 ? `${count} people reacted to your post.` : count === 1 ? 'Someone reacted to your post.' : 'No reactions remain on your post.',
    }),
    ro: count => ({
      title: 'Reacții',
      body: count > 1 ? `${count} persoane au reacționat la postarea ta.` : count === 1 ? 'Cineva a reacționat la postarea ta.' : 'Nu a mai rămas nicio reacție la postarea ta.',
    }),
  },
  repost: {
    'en-GB': () => ({title: 'Repost', body: 'Someone reposted your post.'}),
    ro: () => ({title: 'Repostare', body: 'Cineva ți-a repostat postarea.'}),
  },
  reply: {
    'en-GB': () => ({title: 'Reply', body: 'Someone replied to you.'}),
    ro: () => ({title: 'Răspuns', body: 'Cineva ți-a răspuns.'}),
  },
  mention: {
    'en-GB': () => ({title: 'Mention', body: 'Someone mentioned you.'}),
    ro: () => ({title: 'Mențiune', body: 'Cineva te-a menționat.'}),
  },
  module_event: {
    'en-GB': () => ({title: 'Module update', body: 'A module sent you an update this version of Modula cannot show in full.'}),
    ro: () => ({title: 'Actualizare modul', body: 'Un modul ți-a trimis o actualizare pe care această versiune de Modula nu o poate afișa integral.'}),
  },
  admin_announcement: {
    'en-GB': () => ({title: 'Modula announcement', body: 'There is a Modula announcement this version cannot show in full.'}),
    ro: () => ({title: 'Anunț Modula', body: 'Există un anunț Modula pe care această versiune nu îl poate afișa integral.'}),
  },
  live: {
    'en-GB': () => ({title: 'Live', body: 'Someone you follow went live. This version of Modula cannot open live streams.'}),
    ro: () => ({title: 'Live', body: 'Cineva pe care îl urmărești este live. Această versiune de Modula nu poate deschide transmisii live.'}),
  },
}

const UNKNOWN: Record<NotificationFallbackLocale, Template> = {
  'en-GB': () => ({title: 'Something new', body: 'Something new happened in Modula. This version cannot show it yet — updating Modula will.'}),
  ro: () => ({title: 'Ceva nou', body: 'Ceva nou s-a întâmplat în Modula. Această versiune nu îl poate afișa încă — o actualizare a aplicației o va face.'}),
}

/** Types whose post subject an older client can still open safely. */
const POST_LINK_TYPES = new Set(['like', 'repost', 'reply', 'mention'])

export function applyNotificationFallback(
  item: NotificationDto,
  supportedTypes: ReadonlySet<string> | null,
  locale: NotificationFallbackLocale,
): NotificationDto {
  if (!supportedTypes || supportedTypes.has(item.type)) return item
  const originalType = TYPE_TOKEN.test(item.type) ? item.type : 'unknown'
  const template = TEMPLATES[originalType]?.[locale] ?? UNKNOWN[locale]
  const count = Number.isFinite(item.aggregateCount) ? Math.max(0, Math.floor(item.aggregateCount ?? 1)) : 1
  const {title, body} = template(count)
  // A safe deep link or none: only a stable post route derived here from a
  // well-formed post id. The stored deep link is never forwarded — it may
  // name a route this client does not have.
  const deepLink = POST_LINK_TYPES.has(originalType) && item.resourceType === 'post' && item.resourceId && UUID.test(item.resourceId)
    ? `modula://post/${item.resourceId}`
    : null
  const fallback: NotificationFallbackDto = {
    version: 1,
    originalType,
    locale,
    title,
    body,
    deepLink,
    actions: [],
  }
  return {
    id: item.id,
    type: 'fallback',
    body,
    readAt: item.readAt ?? null,
    ...(item.dismissedAt ? {dismissedAt: item.dismissedAt} : {}),
    ...(item.snoozedUntil ? {snoozedUntil: item.snoozedUntil} : {}),
    createdAt: item.createdAt,
    fallback,
  }
}
